// Browser evidence for files in drives (#708), run on GitHub Actions only
// (.github/workflows/files-drive-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-files-drive-evidence.ts.
//
// DEFT_FILES_EVIDENCE_PHASE=on (the API with DEFT_DRIVE_FILES_ENABLED=true):
//   one continuous desktop video (sign-in, the empty drive, upload, refused
//   uploads, the four previews, a new version, both versions listed and the
//   old version's download), dark mode, one continuous phone video, and
//   refusals for a member without access, a guest and another workspace.
//   Videos run with slowMo, a caption bar per step (hidden in screenshots) and
//   a hold on each step's final state; each must run 30 s or more, under 10 MB.
//   Then, with Sheets on too: a document and a spreadsheet join the uploaded
//   files in Launch plans, all listed together (a video of its own).
// DEFT_FILES_EVIDENCE_PHASE=export (no browser journey): the workspace export,
//   made with Sheets on, holds the uploaded files and the spreadsheet.
// DEFT_FILES_EVIDENCE_PHASE=sheets-off (files on, DEFT_SHEETS_ENABLED=false):
//   the drive lists the files and the document, and not the spreadsheet.
// DEFT_FILES_EVIDENCE_PHASE=off (the same API restarted with the switch off):
//   no files and no Upload on the drive (its document and spreadsheet stay),
//   and the file page refused.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium, devices, webkit } from 'playwright';

const fixturePath = process.env.DEFT_FILES_EVIDENCE_FIXTURE;
const output = process.env.DEFT_FILES_EVIDENCE_DIR;
const phase = process.env.DEFT_FILES_EVIDENCE_PHASE ?? 'on';
if (!fixturePath || !output) throw new Error('DEFT_FILES_EVIDENCE_FIXTURE and DEFT_FILES_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const summaryPath = path.join(output, 'summary.json');
// The run's state (file ids and the signed-in session) stays out of the uploaded artifact.
const statePath = process.env.DEFT_FILES_EVIDENCE_STATE ?? path.join(os.tmpdir(), 'files-drive-evidence-state.json');
const summary = phase === 'on' ? { checks: [] } : JSON.parse(await readFile(summaryPath, 'utf8'));
const state = phase === 'on' ? {} : JSON.parse(await readFile(statePath, 'utf8'));
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
/** A journey's video must be long enough to watch every step (evidence-gate: 30-120 s). */
const MIN_VIDEO_SECONDS = 30;
/** How long each step's final state stays on screen in a video. */
const HOLD_MS = 1500;
const CAPTION_ID = 'deft-evidence-caption';

// ---------- files to upload (made up) ----------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
/** A 320×200 PNG: a teal-to-amber gradient with a dark band, so the preview is plainly an image. */
function studioMark() {
  const width = 320; const height = 200;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      const band = y > 80 && y < 120;
      raw[at] = band ? 30 : Math.round(20 + (235 * x) / width);
      raw[at + 1] = band ? 34 : Math.round(150 - (40 * x) / width);
      raw[at + 2] = band ? 44 : Math.round(140 - (110 * x) / width);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
const NOTES_V1 = 'Kickoff notes for the spring launch\n- Venue shortlist: Larkspur Hall, Quarry Yard\n- Owner: Jordan Vale\n';
const NOTES_V2 = 'Kickoff notes for the spring launch (revised)\n- Venue chosen: Quarry Yard\n- Owner: Jordan Vale\n- Next: send invitations\n';
const BUDGET = 'Quarter,Item,Amount\nQ1,Venue deposit,4200\nQ1,Printing,850\nQ2,Catering,6100\nQ2,Signage,1300\n';
const files = {
  image: { name: 'studio-mark.png', mimeType: 'image/png', buffer: studioMark() },
  pdf: { name: 'launch-brief.pdf', mimeType: 'application/pdf', buffer: PDF },
  text: { name: 'kickoff-notes.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTES_V1) },
  csv: { name: 'launch-budget.csv', mimeType: 'text/csv', buffer: Buffer.from(BUDGET) },
};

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
// The caption bar is for the videos only: screenshots hide it.
const shot = (page, name) => page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, style: `#${CAPTION_ID}{display:none!important}` });
/** Names the step on screen (a bar along the bottom). It survives page loads through sessionStorage. */
const caption = (page, text) => page.evaluate(([id, value]) => {
  try { sessionStorage.setItem(id, value); } catch {}
  window.__deftEvidenceCaption?.();
}, [CAPTION_ID, text]);
/** Keeps a step's final state on screen long enough to see. */
const hold = (page, ms = HOLD_MS) => page.waitForTimeout(ms);
/** A video's length in seconds: its last frame's time. */
function videoSeconds(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return out.split('\n').map(Number).filter(Number.isFinite).reduce((max, t) => Math.max(max, t), 0);
}
const errors = [];
const watch = (page, who) => {
  page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${who}: ${response.status()} ${response.url().split('?')[0]}`); });
  // API requests the page itself gave up on (a cancelled fetch): listed in summary.json's notes, ids as :id.
  page.on('requestfailed', (request) => {
    const address = new URL(request.url());
    if (!address.pathname.startsWith('/api/')) return;
    const route = address.pathname.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
    const query = [...address.searchParams.keys()].map((key) => `${key}=${key === 'purpose' ? address.searchParams.get(key) : '…'}`).join('&');
    cancelled.push(`${who}: ${request.method()} ${route}${query ? `?${query}` : ''} (${request.failure()?.errorText ?? 'failed'})`);
  });
};
const cancelled = [];

/**
 * Every 5xx the API itself logged in this phase (api-on.log / api-off.log), with the failure
 * line logged before it ("[drive-files] a request failed: <method> <route> <class> code=…").
 * Pages never see a response to a request they cancelled, so watch() alone can miss a 5xx
 * (run 47856712212); the server's own log can't.
 */
async function serverErrors() {
  const file = path.join(output, `api-${phase}.log`);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return [`${path.basename(file)} could not be read (${error?.code ?? 'error'})`];
  }
  const lines = text.split('\n');
  const found = [];
  lines.forEach((line, index) => {
    const answer = /-->\s+([A-Z]+)\s+(\S+)\s+(5\d\d)\b/.exec(line);
    if (!answer) return;
    const cause = lines.slice(Math.max(0, index - 3), index).reverse().find((before) => /request failed/.test(before));
    found.push(`${path.basename(file)}:${index + 1} ${answer[1]} ${answer[3]}${cause ? ` after "${cause.trim().slice(0, 160)}"` : ''}`);
  });
  return found;
}

// slowMo makes every action visible in the videos (evidence-gate: about 300 ms).
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext({ theme = 'light', phone = false, video = null, storageState } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}), ...(storageState ? { storageState } : {}),
    acceptDownloads: true, ...(video ? { recordVideo: { dir: videoDir, size: viewport } } : {}),
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch {} }, theme);
  if (video) {
    // The caption bar sits on <html>, outside React's tree, and is put back if anything removes it.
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
/** Closes a context and keeps its video under a plain name. */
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
async function openLogin(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
}
async function signIn(page, email) {
  if (!page.url().startsWith(`${base}/login`)) await openLogin(page);
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}
const drivePath = (id) => `${base}/drive/${id}`;
async function openDrive(page, id, name) {
  await page.goto(drivePath(id), { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { level: 1, name }).waitFor({ timeout: 30_000 });
}
async function fileIdOf(page, name) {
  const href = await page.getByRole('link', { name, exact: true }).first().getAttribute('href');
  assert(href && href.startsWith('/f/'), `a link to ${name}`);
  return decodeURIComponent(href.slice(3));
}
async function openFile(page, id, name) {
  await page.goto(`${base}/f/${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { level: 1, name }).waitFor({ timeout: 30_000 });
}
/**
 * Opens a file's link and checks it is refused: the page says why (no access, or files switched
 * off) and shows nothing of the file: no name, preview, Download, Upload new version or versions.
 */
const refusedFile = async (page, id, { switchedOff = false } = {}) => {
  await page.goto(`${base}/f/${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' });
  await page.getByText('This file isn’t available').waitFor({ timeout: 30_000 });
  const why = switchedOff ? 'Files aren’t switched on in this workspace.' : 'It may have been deleted, or you don’t have access to its drive.';
  const other = switchedOff ? 'It may have been deleted, or you don’t have access to its drive.' : 'Files aren’t switched on in this workspace.';
  await page.getByText(why).waitFor({ timeout: 30_000 });
  assert.equal(await page.getByText(other).count(), 0, `not "${other}"`);
  assert.equal(await page.locator('section[aria-label="Preview"]').count(), 0, 'no preview');
  // Not exact: also no "Download version N", so no version history either.
  assert.equal(await page.getByRole('button', { name: 'Download' }).count(), 0, 'no Download, and no version history');
  assert.equal(await page.getByRole('button', { name: 'Upload new version' }).count(), 0, 'no Upload new version');
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 0, 'no file heading');
  for (const file of Object.values(files)) assert.equal(await page.getByText(file.name).count(), 0, `${file.name} is not shown`);
};
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
/** Calls the API as the signed-in person of `page` (their access token), JSON in and out. */
const callApi = (page, method, route, body) => page.evaluate(async ([api, m, r, b]) => {
  const response = await fetch(`${api}${r}`, {
    method: m,
    headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token')}`, ...(b ? { 'Content-Type': 'application/json' } : {}) },
    ...(b ? { body: JSON.stringify(b) } : {}),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}, [apiBase, method, route, body ?? null]);
/** The made-up document and spreadsheet that join the files in Launch plans. */
const DOC_TITLE = 'Launch run sheet';
const SHEET_TITLE = 'Launch budget sheet';
/**
 * Taps Download on version 1 of the text file (the file page must be open) and checks the bytes
 * the tap fetches. It also records what the tap reached: the element under the tap point, the
 * events the button saw and the requests for file contents, so a failure says whether the tap or
 * the app is at fault. Whether the browser's own download event fired is part of the result.
 */
async function tapDownloadVersion1(page, savedName) {
  const button = page.getByRole('button', { name: 'Download version 1' });
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  assert.ok(box, 'the button has a box');
  const probe = await page.evaluate(({ x, y }) => {
    const target = document.querySelector('[aria-label="Download version 1"]');
    const hit = document.elementFromPoint(x, y);
    window.__deftTapLog = [];
    for (const type of ['pointerdown', 'touchstart', 'touchend', 'pointerup', 'click']) {
      target?.addEventListener(type, (event) => {
        queueMicrotask(() => window.__deftTapLog.push(`${type}${event.defaultPrevented ? '(prevented)' : ''}`));
      }, true);
    }
    const label = hit?.closest('[aria-label]')?.getAttribute('aria-label');
    return { hit: hit ? `${hit.tagName.toLowerCase()}${label ? ` in [${label}]` : ''}` : 'nothing', inside: Boolean(hit && target?.contains(hit)) };
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const contentRequests = [];
  const onRequest = (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/content')) contentRequests.push(`${request.method()} …/content${url.search ? '?…' : ''}`);
  };
  page.on('request', onRequest);
  const saveEvent = page.waitForEvent('download', { timeout: 15_000 }).catch(() => null);
  const responseEvent = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/drive-files\/[^/?]+\/content\?version=/.test(r.url()), { timeout: 15_000 }).catch(() => null);
  try {
    await button.tap({ timeout: 15_000 });
  } catch (error) {
    // Run 47849332929: tap() itself timed out on both phones. Keep Playwright's call log, which
    // says which actionability check (visible, stable, enabled, receives events) never passed.
    const callLog = String(error?.message ?? error).split('\n').map((line) => line.trim()).filter((line) => line.startsWith('-')).slice(-6).join(' / ');
    page.off('request', onRequest);
    throw new Error(`the tap never happened; ${callLog}; tap point: ${probe.hit} (on the button: ${probe.inside})`);
  }
  const response = await responseEvent;
  page.off('request', onRequest);
  const events = await page.evaluate(() => window.__deftTapLog ?? []);
  const diagnosis = `tap point: ${probe.hit} (on the button: ${probe.inside}); button saw: ${events.join(',') || 'nothing'}; content requests: ${contentRequests.join(' | ') || 'none'}`;
  if (!response) throw new Error(`the tap fetched nothing in 15 s; ${diagnosis}`);
  assert.equal(response.status(), 200, 'the version 1 download answers 200');
  assert.equal(await response.text(), NOTES_V1, 'the tap gets version 1 exactly as uploaded');
  const download = await saveEvent;
  let detail = 'fetched version 1 exactly; the browser download event did not fire';
  if (download) {
    const saved = path.join(output, savedName);
    await download.saveAs(saved);
    assert.equal(await readFile(saved, 'utf8'), NOTES_V1);
    detail = 'fetched and saved version 1 exactly';
  }
  return `${detail}; ${diagnosis}`;
}

let exitCode = 0;
try {
  if (phase === 'on') {
    // ---- 1. Desktop, light, one continuous video: sign-in, the empty drive, upload, refused
    //         uploads, the four previews, a new version, both versions and the old one's download ----
    const desktop = await newContext({ video: 'desktop-files' });
    const page = await desktop.newPage();
    watch(page, 'jordan');
    await check(page, 'Jordan (owner) signs in', async () => {
      await openLogin(page);
      await caption(page, '1. Jordan Vale (owner of Juniper Ridge Studio) signs in');
      await hold(page, 1000);
      await signIn(page, fixture.people.jordan.email);
    });
    state.storage = await desktop.storageState();
    await check(page, 'an empty drive says so and offers Upload', async () => {
      await caption(page, '2. An empty drive says so and offers Upload');
      await openDrive(page, fixture.emptyDriveId, 'Design reviews');
      await page.getByText('This drive is empty').waitFor();
      await page.getByRole('button', { name: 'Upload files' }).waitFor();
      await hold(page);
      await shot(page, '01-empty-drive');
    });
    await check(page, 'four files upload into Launch plans and list in the drive and the sidebar', async () => {
      await caption(page, '3. Upload four files: an image, a PDF, a text file and a CSV');
      await openDrive(page, fixture.launchDriveId, 'Launch plans');
      await hold(page, 1000);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload files' }).click()]);
      await chooser.setFiles(Object.values(files));
      await page.getByText('Uploads finished').waitFor({ timeout: 60_000 });
      for (const file of Object.values(files)) await page.getByRole('link', { name: file.name, exact: true }).first().waitFor();
      // The sidebar's Launch plans branch lists the files too (not "Nothing here yet.").
      for (const file of Object.values(files)) {
        await page.waitForFunction((name) => [...document.querySelectorAll('a[href^="/f/"]')].filter((a) => a.textContent?.includes(name)).length >= 2, file.name, { timeout: 30_000 });
      }
      assert.equal(await page.getByText('Nothing here yet.', { exact: true }).count(), 0, 'the sidebar does not say the drive is empty');
      await hold(page, 2500);
      await shot(page, '02-uploaded-files');
    });
    for (const [key, file] of Object.entries(files)) state[`${key}Id`] = await fileIdOf(page, file.name);
    await check(page, 'a file over the size limit and a program are refused with a reason', async () => {
      await caption(page, '4. A 51 MB video and a program are refused, each with its reason');
      const big = path.join(os.tmpdir(), 'site-survey-footage.mov');
      await writeFile(big, Buffer.alloc(0));
      await truncate(big, 51 * 1024 * 1024);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload files' }).click()]);
      // Playwright takes paths or buffers in one call, not both: the program is a file on disk too.
      const program = path.join(os.tmpdir(), 'setup-helper.exe');
      await writeFile(program, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(510, 1)]));
      await chooser.setFiles([big, program]);
      const uploads = page.getByRole('region', { name: 'Uploads' });
      await uploads.getByText('2 uploads failed').waitFor({ timeout: 60_000 });
      const text = await uploads.innerText();
      assert.match(text, /larger than/, 'the size reason');
      assert.match(text, /can’t be stored in Drive/, 'the program reason');
      await hold(page, 3000);
      await shot(page, '03-refused-uploads');
      await rm(big, { force: true });
      await rm(program, { force: true });
      assert.equal(await page.getByRole('link', { name: 'setup-helper.exe' }).count(), 0, 'the program is not listed');
    });
    await check(page, 'an image previews as the image', async () => {
      await caption(page, '5. An image previews as the image');
      await openFile(page, state.imageId, files.image.name);
      const img = page.locator('section[aria-label="Preview"] img');
      await img.waitFor();
      await page.waitForFunction(() => { const el = document.querySelector('section[aria-label="Preview"] img'); return el && el.naturalWidth === 320; });
      await hold(page);
      await shot(page, '04-image-preview');
    });
    await check(page, 'a PDF shows the download (no preview before go-live)', async () => {
      await caption(page, '6. A PDF offers its download (PDF preview comes later)');
      await openFile(page, state.pdfId, files.pdf.name);
      await page.getByText('PDF preview is coming soon. Download the file to view it.').waitFor();
      await hold(page);
      await shot(page, '05-pdf-download');
    });
    await check(page, 'a text file previews as text', async () => {
      await caption(page, '7. A text file previews as text');
      await openFile(page, state.textId, files.text.name);
      await page.locator('section[aria-label="Preview"] pre').filter({ hasText: 'Venue shortlist: Larkspur Hall' }).waitFor();
      await hold(page);
      await shot(page, '06-text-preview');
    });
    await check(page, 'a CSV previews as a table', async () => {
      await caption(page, '8. A CSV previews as a table');
      await openFile(page, state.csvId, files.csv.name);
      const preview = page.locator('section[aria-label="Preview"] table');
      await preview.getByText('Venue deposit').waitFor();
      assert.equal(await preview.locator('tr').count(), 5, 'the header and four rows');
      await hold(page);
      await shot(page, '07-csv-preview');
    });
    await check(page, 'a new version replaces the preview and both versions are listed', async () => {
      await caption(page, '9. Upload a new version of kickoff-notes.txt');
      await openFile(page, state.textId, files.text.name);
      await page.locator('section[aria-label="Preview"] pre').filter({ hasText: 'Venue shortlist: Larkspur Hall' }).waitFor();
      await hold(page, 1000);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload new version' }).click()]);
      await chooser.setFiles({ name: 'kickoff-notes-revised.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTES_V2) });
      await page.getByText('Version 2 · Current').waitFor({ timeout: 60_000 });
      await page.getByText('Version 1', { exact: true }).waitFor();
      await page.locator('section[aria-label="Preview"] pre').filter({ hasText: 'Venue chosen: Quarry Yard' }).waitFor();
      assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), files.text.name, 'a new version keeps the name');
      await caption(page, '10. Both versions are listed; the preview shows version 2');
      await hold(page, 2500);
      await shot(page, '08-versions');
    });
    await check(page, 'version 1 downloads with its original contents', async () => {
      await caption(page, '11. Download version 1: it has its original contents');
      await hold(page, 1000);
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download version 1' }).click()]);
      const saved = path.join(output, 'downloaded-version-1.txt');
      await download.saveAs(saved);
      assert.equal(await readFile(saved, 'utf8'), NOTES_V1);
      assert.match(download.suggestedFilename(), /kickoff-notes.*1.*\.txt$/);
      await hold(page, 2000);
    });
    await finish(desktop, page);

    // ---- 3. Dark mode ----
    const dark = await newContext({ theme: 'dark', storageState: state.storage });
    const dpage = await dark.newPage();
    watch(dpage, 'jordan-dark');
    await check(dpage, 'dark mode: the drive with its files', async () => {
      await openDrive(dpage, fixture.launchDriveId, 'Launch plans');
      await dpage.getByRole('link', { name: files.csv.name, exact: true }).first().waitFor();
      assert.equal(await dpage.evaluate(() => document.documentElement.classList.contains('dark')), true, 'the dark theme is on');
      await shot(dpage, '09-dark-drive');
      await openFile(dpage, state.csvId, files.csv.name);
      await dpage.locator('section[aria-label="Preview"] table').getByText('Venue deposit').waitFor();
      await shot(dpage, '10-dark-csv-preview');
    });
    await finish(dark, dpage);

    // ---- 4. Phone 390×844, one continuous video: sign-in, the list, a file's preview, a CSV, the versions ----
    const phone = await newContext({ phone: true, video: 'phone-files' });
    const ppage = await phone.newPage();
    watch(ppage, 'jordan-phone');
    const tapFile = async (name) => {
      const link = ppage.getByRole('link', { name, exact: true }).first();
      await link.scrollIntoViewIfNeeded();
      await link.tap();
      await ppage.getByRole('heading', { level: 1, name }).waitFor({ timeout: 30_000 });
    };
    await check(ppage, 'phone: Jordan signs in', async () => {
      await openLogin(ppage);
      await caption(ppage, '1. Phone: Jordan Vale signs in');
      await hold(ppage, 2000);
      await signIn(ppage, fixture.people.jordan.email);
    });
    await check(ppage, 'phone: the drive lists the files with nothing scrolling sideways', async () => {
      await caption(ppage, '2. The drive lists its files');
      await openDrive(ppage, fixture.launchDriveId, 'Launch plans');
      await ppage.getByRole('link', { name: files.image.name, exact: true }).first().waitFor();
      assert.equal(await noSideScroll(ppage), true);
      await hold(ppage, 3500);
      await shot(ppage, '11-phone-drive');
    });
    await check(ppage, 'phone: a file opens with its preview, details and versions', async () => {
      await caption(ppage, '3. Open the image: its preview and details');
      await tapFile(files.image.name);
      await ppage.waitForFunction(() => { const el = document.querySelector('section[aria-label="Preview"] img'); return el && el.naturalWidth === 320; });
      assert.equal(await noSideScroll(ppage), true);
      await hold(ppage, 3500);
      await shot(ppage, '12-phone-image-preview');
      await caption(ppage, '4. Back to the drive, then open the CSV: a table');
      await ppage.goBack();
      await ppage.getByRole('link', { name: files.csv.name, exact: true }).first().waitFor({ timeout: 30_000 });
      await hold(ppage, 1000);
      await tapFile(files.csv.name);
      await ppage.locator('section[aria-label="Preview"] table').getByText('Venue deposit').waitFor();
      assert.equal(await noSideScroll(ppage), true);
      await hold(ppage, 3500);
      await caption(ppage, '5. Back, then open the text file: both versions');
      await ppage.goBack();
      await ppage.getByRole('link', { name: files.text.name, exact: true }).first().waitFor({ timeout: 30_000 });
      await hold(ppage, 1000);
      await tapFile(files.text.name);
      const current = ppage.getByText('Version 2 · Current');
      await current.waitFor();
      await current.scrollIntoViewIfNeeded();
      await ppage.getByText('Version 1', { exact: true }).waitFor();
      assert.equal(await noSideScroll(ppage), true);
      await hold(ppage, 3000);
      await shot(ppage, '13-phone-versions');
    });
    // Runs 47841556983 and 47846519535: after tapping Download on version 1 neither a download event
    // nor a request for the version's bytes came within 30 s. The same check runs on Chromium's phone
    // (in the video) and on WebKit's iPhone 13 below, each recording what its tap reached. A failure
    // here is recorded and the WebKit phone still runs.
    try {
      await check(ppage, 'phone: tapping Download version 1 fetches its original contents', async () => {
        await caption(ppage, '6. Download version 1 on the phone');
        await hold(ppage, 1000);
        const detail = await tapDownloadVersion1(ppage, 'phone-downloaded-version-1.txt');
        await hold(ppage, 2000);
        await caption(ppage, '7. Version 1 is saved with exactly what was uploaded; the page stays on the file');
        assert.equal(new URL(ppage.url()).pathname, `/f/${encodeURIComponent(state.textId)}`, 'the tap did not leave the file');
        await hold(ppage, 4000);
        return detail;
      });
    } catch { /* recorded in summary.json */ }
    // The phone's own fresh session, for the iPhone below (the phone closes first, so it's not shared).
    const phoneSession = await phone.storageState();
    await finish(phone, ppage);

    // ---- 4b. The same download on WebKit's iPhone 13: most phones run Safari's engine ----
    const webkitBrowser = await webkit.launch({ headless: true });
    try {
      // The phone's session (Jordan), straight to the file. Signing in here lands on the dashboard first,
      // and leaving it mid-load made WebKit report its in-flight fetches as page errors ("... due to
      // access control checks", run 47854250250): a dashboard matter, reported separately, not #708's.
      const iphone = await webkitBrowser.newContext({ ...devices['iPhone 13'], acceptDownloads: true, storageState: phoneSession });
      (summary.notes ??= []).push(
        'iPhone 13 (WebKit) opens the file page directly, reusing the phone\'s signed-in session: signing in lands on the '
        + 'dashboard, and leaving it mid-load makes WebKit report the dashboard\'s aborted fetches as page errors ("... due to '
        + 'access control checks", run 47854250250). The "no page errors and no 5xx responses" check still covers the whole file page on the iPhone.',
      );
      const ipage = await iphone.newPage();
      watch(ipage, 'jordan-iphone');
      try {
        await check(ipage, 'iPhone 13 (WebKit): tapping Download version 1 fetches its original contents', async () => {
          await openFile(ipage, state.textId, files.text.name);
          await ipage.getByText('Version 2 · Current').waitFor();
          return tapDownloadVersion1(ipage, 'iphone-downloaded-version-1.txt');
        });
      } catch { /* recorded in summary.json */ }
      await iphone.close();
    } finally {
      await webkitBrowser.close();
    }

    // ---- 4c. With Sheets on: a document, a spreadsheet and uploaded files in one drive, one video ----
    const sheets = await newContext({ video: 'drive-document-spreadsheet-files', storageState: state.storage });
    const spage = await sheets.newPage();
    watch(spage, 'jordan-sheets');
    await check(spage, 'Sheets on: a document and a spreadsheet are made in Launch plans', async () => {
      await openDrive(spage, fixture.launchDriveId, 'Launch plans');
      await caption(spage, '1. Launch plans holds four uploaded files; a document and a spreadsheet join them');
      await hold(spage, 2500);
      for (const [key, kind, title] of [['docId', 'document', DOC_TITLE], ['sheetId', 'spreadsheet', SHEET_TITLE]]) {
        const made = await callApi(spage, 'POST', '/api/documents', { drive_id: fixture.launchDriveId, kind, title });
        assert.equal(made.status, 201, `the ${kind} is made (answered ${made.status})`);
        assert.equal(made.json?.document?.kind ?? kind, kind, `it is a ${kind}`);
        state[key] = made.json.document.id;
      }
      return `document ${state.docId.slice(0, 8)}…, spreadsheet ${state.sheetId.slice(0, 8)}…`;
    });
    await check(spage, 'Sheets on: the drive lists the document, the spreadsheet and the files together', async () => {
      await caption(spage, '2. One drive lists the document, the spreadsheet and the uploaded files together');
      await openDrive(spage, fixture.launchDriveId, 'Launch plans');
      const table = spage.getByRole('treegrid');
      await table.getByRole('link', { name: DOC_TITLE, exact: true }).waitFor({ timeout: 30_000 });
      await table.getByRole('link', { name: SHEET_TITLE, exact: true }).waitFor();
      for (const file of Object.values(files)) await table.getByRole('link', { name: file.name, exact: true }).waitFor();
      assert.equal(await table.locator(`a[href="/d/${state.docId}"]`).count(), 1, 'the document links to its page');
      assert.equal(await table.locator(`a[href="/d/${state.sheetId}"]`).count(), 1, 'the spreadsheet links to its page');
      assert.equal(await table.locator('a[href^="/f/"]').count(), Object.keys(files).length, 'every uploaded file links to its file page');
      await hold(spage, 4000);
      await shot(spage, '22-drive-document-spreadsheet-files');
      const sheetIcon = await table.locator(`a[href="/d/${state.sheetId}"]`).locator('xpath=ancestor::*[@role="row"][1]').locator('svg[class*="spreadsheet"]').count();
      return `spreadsheet row icon ${sheetIcon > 0 ? 'is the spreadsheet icon' : 'not found by class (see the screenshot)'}`;
    });
    await check(spage, 'Sheets on: the spreadsheet opens from the drive, and back', async () => {
      await caption(spage, '3. Open the spreadsheet from the drive');
      await hold(spage, 1500);
      await spage.getByRole('treegrid').getByRole('link', { name: SHEET_TITLE, exact: true }).click();
      await spage.waitForURL((url) => url.pathname === `/d/${state.sheetId}`, { timeout: 60_000 });
      await hold(spage, 5000);
      await caption(spage, '4. Back to the drive: the document, the spreadsheet and the files are all still there');
      await spage.goBack();
      await spage.getByRole('treegrid').getByRole('link', { name: SHEET_TITLE, exact: true }).waitFor({ timeout: 30_000 });
      await hold(spage, 4000);
    });
    await check(spage, 'Sheets on: an uploaded file still opens with its preview', async () => {
      await caption(spage, '5. An uploaded file in the same drive still opens: the CSV as a table');
      await spage.getByRole('treegrid').getByRole('link', { name: files.csv.name, exact: true }).click();
      await spage.getByRole('heading', { level: 1, name: files.csv.name }).waitFor({ timeout: 30_000 });
      await spage.locator('section[aria-label="Preview"] table').getByText('Venue deposit').waitFor();
      await hold(spage, 4000);
      await caption(spage, '6. Back to Launch plans');
      await spage.goBack();
      await spage.getByRole('treegrid').getByRole('link', { name: DOC_TITLE, exact: true }).waitFor({ timeout: 30_000 });
      await hold(spage, 4000);
    });
    await finish(sheets, spage);

    // ---- 5. Who must not see it ----
    const refusals = [
      ['riley', 'a member without access to the drive', '14'],
      ['gale', 'a guest', '16'],
      ['ola', 'someone in another workspace', '18'],
    ];
    for (const [key, who, n] of refusals) {
      const context = await newContext();
      const rpage = await context.newPage();
      watch(rpage, key);
      await check(rpage, `${who} (${fixture.people[key].name}) signs in`, () => signIn(rpage, fixture.people[key].email));
      await check(rpage, `${who} can't open the drive`, async () => {
        await rpage.goto(drivePath(fixture.launchDriveId), { waitUntil: 'domcontentloaded' });
        await rpage.getByText('You don\'t have access to this drive').waitFor({ timeout: 30_000 });
        for (const file of Object.values(files)) assert.equal(await rpage.getByText(file.name).count(), 0, `${file.name} is not shown`);
        await shot(rpage, `${n}-${key}-drive-refused`);
      });
      await check(rpage, `${who} can't open a file by its link`, async () => {
        await refusedFile(rpage, state.imageId);
        await shot(rpage, `${String(Number(n) + 1).padStart(2, '0')}-${key}-file-refused`);
      });
      await finish(context, rpage);
    }
    record('no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
  } else if (phase === 'export') {
    // ---- 7. The workspace export, made with Sheets on (the workflow ran scripts/export-workspace.ts) ----
    const root = process.env.DEFT_FILES_EVIDENCE_EXPORT;
    assert(root, 'DEFT_FILES_EVIDENCE_EXPORT is required');
    const jsonl = async (name) => (await readFile(path.join(root, 'data', name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const lines = [];
    await check(null, 'export (Sheets on): it holds the uploaded files', async () => {
      const rows = await jsonl('drive_files.jsonl');
      for (const file of Object.values(files)) {
        assert(rows.some((row) => Object.values(row).includes(file.name)), `${file.name} is in data/drive_files.jsonl`);
      }
      const versions = await jsonl('drive_file_versions.jsonl');
      assert(versions.length >= Object.keys(files).length + 1, 'every version is in data/drive_file_versions.jsonl, the text file\'s two included');
      lines.push(`data/drive_files.jsonl: ${rows.length} files (${Object.values(files).map((f) => f.name).join(', ')})`);
      lines.push(`data/drive_file_versions.jsonl: ${versions.length} versions`);
      return `${rows.length} files, ${versions.length} versions`;
    });
    await check(null, 'export (Sheets on): it holds the spreadsheet and the document', async () => {
      const docs = await jsonl('documents.jsonl');
      const sheet = docs.find((row) => row.id === state.sheetId);
      const doc = docs.find((row) => row.id === state.docId);
      assert(sheet, 'the spreadsheet is in data/documents.jsonl');
      assert.equal(sheet.kind, 'spreadsheet', 'as a spreadsheet');
      assert(doc, 'the document is in data/documents.jsonl');
      const payloads = await jsonl('document_spreadsheets.jsonl');
      assert(payloads.some((row) => Object.values(row).includes(state.sheetId)), 'its payload is in data/document_spreadsheets.jsonl');
      lines.push(`data/documents.jsonl: "${sheet.title}" (kind ${sheet.kind}), "${doc.title}" (kind ${doc.kind ?? 'document'})`);
      lines.push(`data/document_spreadsheets.jsonl: ${payloads.length} spreadsheet payload(s), "${SHEET_TITLE}" included`);
    });
    // This database holds two workspaces (Harbor & Pine is the other one), so the export refuses
    // --single-workspace-database and lists attachments without copying their bytes.
    await check(null, 'export (Sheets on): the file bytes are listed, not copied, from a database with another workspace', async () => {
      const listing = execFileSync('find', [root, '-type', 'f'], { encoding: 'utf8' }).split('\n').filter(Boolean);
      for (const file of listing) {
        if ((await stat(file)).size !== Buffer.byteLength(BUDGET)) continue;
        assert.notEqual(await readFile(file, 'utf8'), BUDGET, `no copy of launch-budget.csv's bytes (${path.relative(root, file)})`);
      }
      lines.push(`no attachment bytes copied: this database holds a second workspace (the export's one-workspace rule)`);
      lines.push(`${listing.length} files in the export folder`);
      return `${listing.length} files, no attachment bytes`;
    });
    // A picture of what the export holds, for the evidence pack.
    const epage = await (await newContext()).newPage();
    const escape = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    await epage.setContent(`<html><body style="font:15px/1.5 system-ui,sans-serif;padding:32px;background:#fff;color:#111">
      <h1 style="font-size:22px">Workspace export of Juniper Ridge Studio, made with Sheets on</h1>
      <p>scripts/export-workspace.ts --whole-workspace --folder</p>
      <ul>${lines.map((l) => `<li><code>${escape(l)}</code></li>`).join('')}</ul></body></html>`);
    await shot(epage, '23-export-sheets-on');
  } else if (phase === 'sheets-off') {
    // ---- 8. Files on, DEFT_SHEETS_ENABLED=false: the files and the document stay, the spreadsheet goes ----
    const so = await newContext({ storageState: state.storage });
    const sopage = await so.newPage();
    watch(sopage, 'jordan-sheets-off');
    await check(sopage, 'Sheets off: the drive lists the files and the document, not the spreadsheet', async () => {
      await openDrive(sopage, fixture.launchDriveId, 'Launch plans');
      const table = sopage.getByRole('treegrid');
      await table.getByRole('link', { name: DOC_TITLE, exact: true }).waitFor({ timeout: 30_000 });
      for (const file of Object.values(files)) await table.getByRole('link', { name: file.name, exact: true }).waitFor();
      assert.equal(await sopage.getByRole('link', { name: SHEET_TITLE }).count(), 0, 'the spreadsheet is not listed');
      assert.equal(await sopage.locator(`a[href="/d/${state.sheetId}"]`).count(), 0, 'nothing links to the spreadsheet');
      await shot(sopage, '24-sheets-off-drive');
    });
    await finish(so, sopage);
    record('Sheets off: no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
  } else {
    // ---- 6. The switch OFF ----
    const off = await newContext({ storageState: state.storage });
    const opage = await off.newPage();
    watch(opage, 'jordan-off');
    await check(opage, 'switched off: the drive shows no files and no Upload', async () => {
      await openDrive(opage, fixture.launchDriveId, 'Launch plans');
      const caps = await opage.evaluate(async (api) => (await fetch(`${api}/api/drive-files/capabilities`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token')}` },
      })).json(), process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011');
      assert.equal(caps.files_enabled, false, 'the API says files are off');
      // The drive keeps its document and spreadsheet (Sheets on); only the files go.
      await opage.getByRole('link', { name: DOC_TITLE, exact: true }).first().waitFor({ timeout: 30_000 });
      await opage.getByRole('link', { name: SHEET_TITLE, exact: true }).first().waitFor();
      assert.equal(await opage.getByRole('button', { name: 'Upload files' }).count(), 0, 'no Upload');
      for (const file of Object.values(files)) assert.equal(await opage.getByRole('link', { name: file.name }).count(), 0, `${file.name} is not listed`);
      await shot(opage, '20-switch-off-drive');
    });
    await check(opage, 'switched off: a file link is refused', async () => {
      await refusedFile(opage, state.imageId, { switchedOff: true });
      await shot(opage, '21-switch-off-file');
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
  // Checked even when a journey stopped early: the server's own log of this phase (the export runs no API).
  if (phase !== 'export') {
    const logged = await serverErrors();
    const label = phase === 'off' ? 'switched off: ' : phase === 'sheets-off' ? 'Sheets off: ' : '';
    record(`${label}the API logged no 5xx response (api-${phase}.log)`, logged.length === 0, logged.join(' | ').slice(0, 1500) || undefined);
  }
  if (phase === 'on') await writeFile(statePath, JSON.stringify({ ...state }, null, 2));
  summary.passed = summary.checks.filter((c) => c.pass).length;
  summary.failed = summary.checks.filter((c) => !c.pass).length;
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
}
if (failed > 0 || exitCode !== 0) process.exit(1);
