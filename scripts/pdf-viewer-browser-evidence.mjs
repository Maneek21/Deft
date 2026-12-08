// Browser evidence for the PDF viewer (#721), run on GitHub Actions only
// (.github/workflows/pdf-viewer-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-pdf-viewer-evidence.ts; PDFs from scripts/pdf-viewer-evidence-pdfs.mjs.
//
// DEFT_PDF_EVIDENCE_PHASE=on (the API with files and the PDF viewer switched on):
//   one continuous desktop video (sign-in, upload two PDFs, a four-page brief opening and paging
//   in the viewer, a file that shows "Part of this file may not show here" and its Download),
//   dark mode, one continuous phone video, the brief on WebKit's iPhone 13 (a proxy for Safari,
//   not Safari), and refusals for a member without access and someone in another workspace.
//   Videos run with slowMo, a caption bar per step (hidden in screenshots) and a hold on each
//   step's final state; each must run 30 s or more, under 10 MB.
// DEFT_PDF_EVIDENCE_PHASE=off (the same API restarted with files on and the viewer switch unset):
//   the PDF shows the normal download card and nothing under /pdf-viewer/ is asked for.
// Every check goes to summary.json; the process exits 1 if any check failed. Page errors,
// console errors and 5xx responses (seen by the pages and logged by the API) are checks too.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, devices, webkit } from 'playwright';

const fixturePath = process.env.DEFT_PDF_EVIDENCE_FIXTURE;
const output = process.env.DEFT_PDF_EVIDENCE_DIR;
const pdfDir = process.env.DEFT_PDF_EVIDENCE_PDFS;
const phase = process.env.DEFT_PDF_EVIDENCE_PHASE ?? 'on';
if (!fixturePath || !output || !pdfDir) throw new Error('DEFT_PDF_EVIDENCE_FIXTURE, DEFT_PDF_EVIDENCE_DIR and DEFT_PDF_EVIDENCE_PDFS are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const summaryPath = path.join(output, 'summary.json');
// The run's state (file ids and the signed-in session) stays out of the uploaded artifact.
const statePath = process.env.DEFT_PDF_EVIDENCE_STATE ?? path.join(os.tmpdir(), 'pdf-viewer-evidence-state.json');
const summary = phase === 'on' ? { checks: [] } : JSON.parse(await readFile(summaryPath, 'utf8'));
const state = phase === 'on' ? {} : JSON.parse(await readFile(statePath, 'utf8'));
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
/** A journey's video must be long enough to watch every step (evidence-gate: 30-120 s). */
const MIN_VIDEO_SECONDS = 30;
/** How long each step's final state stays on screen in a video. */
const HOLD_MS = 1500;
const CAPTION_ID = 'deft-evidence-caption';
const NOTICE = 'Part of this file may not show here. Download it to see everything.';
const OFF_CARD = 'PDF preview is coming soon. Download the file to view it.';

const files = {
  brief: { name: 'spring-launch-brief.pdf', mimeType: 'application/pdf', buffer: await readFile(path.join(pdfDir, 'spring-launch-brief.pdf')) },
  scan: { name: 'supplier-scan.pdf', mimeType: 'application/pdf', buffer: await readFile(path.join(pdfDir, 'supplier-scan.pdf')) },
};
/** The brief's pages and a phrase each page's text layer must hold. */
const BRIEF_PAGES = [[1, 'Spring launch brief'], [2, 'Venues compared'], [3, 'Moodboard'], [4, 'Timeline']];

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
// The caption bar is for the videos only: screenshots hide it. It is hidden in the app's page
// only. Playwright's `style` screenshot option adds a <style> to every frame, and the viewer
// frame's CSP (style-src: its own hash) rightly blocks that, which shows as a console error.
const captionShown = (page, shown) => page.evaluate(([id, on]) => {
  const bar = document.getElementById(id);
  if (bar) bar.style.visibility = on ? '' : 'hidden';
}, [CAPTION_ID, shown]);
const shot = async (page, name) => {
  await captionShown(page, false);
  try {
    // caret 'initial': Playwright's default ('hide') adds a stylesheet to every frame, which
    // the viewer frame's CSP refuses in WebKit (one refusal per WebKit screenshot).
    await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, caret: 'initial' });
  } finally {
    await captionShown(page, true);
  }
};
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
const consoleErrors = [];
const expected4xx = [];
/** Log only: each CSP violation any frame reports (directive, blocked, source), for the notes. */
const cspViolations = [];
/**
 * Evidence-tool limit (8 Dec, run 48043502208): for a WebKit screenshot, Playwright 1.64.1's
 * screenshotter (inPagePrepareForScreenshots, syncAnimations) appends <style>body {}</style>
 * to every frame from its utility world. The viewer frame's CSP refuses it, as it should.
 * Only that refusal is set aside, and only when the same person's frame log shows both the
 * `body {}` style added and a style-src-elem violation in a child frame; it goes to the notes.
 */
const toolLimit = [];
function withoutScreenshotToolStyle(lines) {
  const count = (pattern) => {
    const counts = new Map();
    for (const v of cspViolations) {
      const m = pattern.exec(v);
      if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
    }
    return counts;
  };
  const added = count(/^(.+?): \[frame-style\] added STYLE to HEAD: body \{\}$/);
  const refused = count(/^(.+?): \[csp-violation\] style-src-elem blocked=inline .* frame=child$/);
  return lines.filter((line) => {
    const m = /^(.+?): Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive/.exec(line);
    if (!m || Math.min(added.get(m[1]) ?? 0, refused.get(m[1]) ?? 0) <= 0) return true;
    added.set(m[1], added.get(m[1]) - 1);
    refused.set(m[1], refused.get(m[1]) - 1);
    toolLimit.push(line);
    return false;
  });
}
/** Every request for the viewer's own files, per person, to prove when it is never loaded. */
const viewerRequests = new Map();
const watch = (page, who) => {
  viewerRequests.set(who, []);
  page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.warn(`[csp-violation] ${e.effectiveDirective} blocked=${e.blockedURI || '-'} source=${e.sourceFile || '-'}:${e.lineNumber}:${e.columnNumber} sample=${e.sample || '-'} frame=${window.top === window ? 'top' : 'child'}`);
    }, true);
    if (window.top === window) return;
    // Log only: every <style>/<link> added to a frame (the screenshot tool's own shows here).
    new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) {
        if (n.nodeName === 'STYLE' || n.nodeName === 'LINK') {
          console.warn(`[frame-style] added ${n.nodeName} to ${r.target.nodeName}: ${(n.textContent ?? '').slice(0, 80)}`);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }).catch(() => {});
  page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${who}: ${response.status()} ${response.url().split('?')[0]}`); });
  // Console errors from the page and from the viewer frame (Playwright reports both here).
  // The browser's own "Failed to load resource" line for a 4xx (a refused file, a signed-out
  // check) is the refusal the journey asks for, not an error: listed in summary.json's notes.
  // A 5xx is caught by the response check above.
  page.on('console', (message) => {
    if (message.text().startsWith('[csp-violation]') || message.text().startsWith('[frame-style]')) { cspViolations.push(`${who}: ${message.text().slice(0, 1400)}`); return; }
    if (message.type() !== 'error') return;
    const line = `${who}: ${message.text().slice(0, 200)}`;
    if (/^Failed to load resource: the server responded with a status of 4\d\d\b/.test(message.text())) expected4xx.push(line);
    else consoleErrors.push(line);
  });
  page.on('request', (request) => {
    const address = new URL(request.url());
    if (address.pathname.startsWith('/pdf-viewer/')) viewerRequests.get(who).push(address.pathname);
  });
};

/** Every 5xx the API itself logged in this phase (api-on.log / api-off.log). */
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
    // It is drawn in the app's page only: the viewer frame is sandboxed and has no sessionStorage.
    await context.addInitScript((id) => {
      if (window.top !== window) return;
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
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
/** What the API says about the switches, asked with the page's own session. */
const capabilities = (page) => page.evaluate(async (apiUrl) => (await fetch(`${apiUrl}/api/drive-files/capabilities`, {
  headers: { Authorization: `Bearer ${localStorage.getItem('deft-access-token')}` },
})).json(), api);

/** The viewer's frame: sandboxed allow-scripts only, no referrer. */
async function viewerFrame(page) {
  const iframe = page.locator('iframe[data-pdf-viewer]');
  await iframe.waitFor({ state: 'attached', timeout: 30_000 });
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'the frame is sandboxed with allow-scripts only');
  const frame = await (await iframe.elementHandle()).contentFrame();
  assert(frame, 'the viewer frame is there');
  return frame;
}
/** Waits for the viewer to finish loading and paint page 1 (the loading skeleton gone). */
async function viewerShown(page) {
  await page.locator('[data-preview="pdf"]:not(:has([aria-busy="true"]))').waitFor({ timeout: 45_000 });
  assert.equal(await page.locator('[data-pdf-ended]').count(), 0, 'the viewer did not end in the download card');
  return viewerFrame(page);
}
/** Log only (8 Dec): whether the frame's own stylesheet applied (body margin 0) and its <style> elements. */
async function frameStyleProbe(frame, who) {
  const probe = await frame.evaluate(() => ({
    bodyMarginTop: getComputedStyle(document.body).marginTop,
    pagesGap: getComputedStyle(document.getElementById('pages') ?? document.body).rowGap,
    styleSheets: document.styleSheets.length,
    adopted: Array.isArray(document.adoptedStyleSheets) || !!document.adoptedStyleSheets ? document.adoptedStyleSheets.length : 'none',
    styles: [...document.querySelectorAll('style, link')].map((n) => `${n.nodeName}@${n.parentNode?.nodeName}:${n.sheet ? 'applied' : 'no sheet'}:${(n.textContent ?? '').slice(0, 60)}`),
    adoptedStyleSheetsInDocument: 'adoptedStyleSheets' in document,
    replaceSync: typeof CSSStyleSheet.prototype.replaceSync,
    fontFaceApi: typeof FontFace,
    documentFonts: document.fonts ? [...document.fonts].map((f) => `${f.family}:${f.status}`).slice(0, 12) : 'none',
  })).catch((e) => ({ error: String(e?.message ?? e).slice(0, 200) }));
  (summary.notes ??= []).push(`[${phase}] frame style probe (${who}, log only): ${JSON.stringify(probe)}`);
}
/** Scrolls the viewer to a page and waits until it is painted and its text layer holds `phrase`. */
async function showPage(frame, n, phrase) {
  await frame.evaluate((k) => document.querySelector(`.page[data-page="${k}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), n);
  await frame.waitForFunction((k) => !!document.querySelector(`.page[data-page="${k}"] canvas`), n, { timeout: 20_000 });
  await frame.waitForFunction(([k, p]) => (document.querySelector(`.page[data-page="${k}"] .textLayer`)?.textContent ?? '').replace(/\s+/g, ' ').includes(p), [n, phrase], { timeout: 20_000 });
  // The canvas really has ink on it (not a blank page): some pixel near the top band is not white.
  const inked = await frame.evaluate((k) => {
    const canvas = document.querySelector(`.page[data-page="${k}"] canvas`);
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, Math.max(1, Math.round(canvas.height * 0.12))).data;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200) return true;
    return false;
  }, n);
  assert.equal(inked, true, `page ${n} is painted`);
}
const pageCount = (frame) => frame.evaluate(() => document.querySelectorAll('.page[data-page]').length);
/** Clicks a Download button and checks the saved bytes are the uploaded file's. */
async function downloadMatches(page, button, file, savedName) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), button.click()]);
  const saved = path.join(output, savedName);
  await download.saveAs(saved);
  assert.ok((await readFile(saved)).equals(file.buffer), `${savedName} is the uploaded file, byte for byte`);
}

let exitCode = 0;
try {
  if (phase === 'on') {
    // ---- 1. Desktop, light, one continuous video ----
    const desktop = await newContext({ video: 'desktop-pdf-viewer' });
    const page = await desktop.newPage();
    watch(page, 'jordan');
    await check(page, 'Jordan (owner) signs in', async () => {
      await openLogin(page);
      await caption(page, '1. Jordan Vale (owner of Juniper Ridge Studio) signs in');
      await hold(page, 1000);
      await signIn(page, fixture.people.jordan.email);
    });
    state.storage = await desktop.storageState();
    await check(page, 'the API says files and the PDF viewer are on', async () => {
      const caps = await capabilities(page);
      assert.equal(caps.files_enabled, true, 'files on');
      assert.equal(caps.pdf_viewer, true, 'the PDF viewer on');
    });
    await check(page, 'two PDFs upload into Launch plans', async () => {
      await caption(page, '2. Upload two PDFs: a four-page launch brief and a supplier scan');
      await openDrive(page, fixture.launchDriveId, 'Launch plans');
      await hold(page, 1000);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload files' }).click()]);
      await chooser.setFiles(Object.values(files));
      await page.getByText('Uploads finished').waitFor({ timeout: 60_000 });
      for (const file of Object.values(files)) await page.getByRole('link', { name: file.name, exact: true }).first().waitFor();
      await hold(page, 2000);
      await shot(page, '01-uploaded-pdfs');
    });
    for (const [key, file] of Object.entries(files)) state[`${key}Id`] = await fileIdOf(page, file.name);
    await check(page, 'the four-page brief opens in the viewer on page 1', async () => {
      await caption(page, '3. Open the brief: the PDF shows in the viewer');
      await openFile(page, state.briefId, files.brief.name);
      const frame = await viewerShown(page);
      await showPage(frame, 1, BRIEF_PAGES[0][1]);
      assert.equal(await pageCount(frame), 4, 'four pages laid out');
      await hold(page, 2500);
      await shot(page, '02-viewer-page-1');
    });
    await check(page, 'paging through the brief paints pages 2, 3 and 4', async () => {
      const frame = await viewerFrame(page);
      for (const [n, phrase] of BRIEF_PAGES.slice(1)) {
        await caption(page, `${2 + n}. Scroll to page ${n}: ${phrase}`);
        await showPage(frame, n, phrase);
        await hold(page, 2000);
        if (n === 3) await shot(page, '03-viewer-page-3-picture');
      }
      await caption(page, '7. Back to page 1');
      await showPage(frame, 1, BRIEF_PAGES[0][1]);
      await hold(page);
      return 'pages 1-4 painted, each with its text layer';
    });
    await check(page, 'a file the viewer can only partly show says so, with Download', async () => {
      await caption(page, '8. Open the supplier scan: part of it can’t show here, and the page says so');
      await openFile(page, state.scanId, files.scan.name);
      const notice = page.locator('[data-pdf-notice="part-missing"]');
      await notice.waitFor({ timeout: 45_000 });
      assert.equal((await notice.innerText()).includes(NOTICE), true, 'the notice text');
      await hold(page, 2500);
      await shot(page, '04-part-missing-notice');
    });
    await check(page, 'the notice’s Download saves the whole file', async () => {
      await caption(page, '9. Download from the notice: the whole file, exactly as uploaded');
      await hold(page, 1000);
      await downloadMatches(page, page.locator('[data-pdf-notice="part-missing"]').getByRole('button', { name: 'Download' }), files.scan, 'downloaded-supplier-scan.pdf');
      await hold(page, 2500);
    });
    await finish(desktop, page);

    // ---- 2. Dark mode ----
    const dark = await newContext({ theme: 'dark', storageState: state.storage });
    const dpage = await dark.newPage();
    watch(dpage, 'jordan-dark');
    await check(dpage, 'dark mode: the brief in the viewer, the frame in the dark theme', async () => {
      await openFile(dpage, state.briefId, files.brief.name);
      const frame = await viewerShown(dpage);
      await showPage(frame, 1, BRIEF_PAGES[0][1]);
      assert.equal(await dpage.evaluate(() => document.documentElement.classList.contains('dark')), true, 'the app is dark');
      assert.equal(await frame.evaluate(() => document.documentElement.dataset.theme), 'dark', 'the frame is dark');
      await shot(dpage, '05-dark-viewer');
    });
    await finish(dark, dpage);

    // ---- 3. Phone 390×844, one continuous video ----
    const phone = await newContext({ phone: true, video: 'phone-pdf-viewer' });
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
    await check(ppage, 'phone: the drive lists both PDFs', async () => {
      await caption(ppage, '2. The Launch plans drive lists both PDFs');
      await openDrive(ppage, fixture.launchDriveId, 'Launch plans');
      await ppage.getByRole('link', { name: files.brief.name, exact: true }).first().waitFor();
      assert.equal(await noSideScroll(ppage), true, 'nothing scrolls sideways');
      await hold(ppage, 2500);
    });
    await check(ppage, 'phone: the brief opens in the viewer and pages through', async () => {
      await caption(ppage, '3. Tap the brief: it shows in the viewer');
      await tapFile(files.brief.name);
      const frame = await viewerShown(ppage);
      await showPage(frame, 1, BRIEF_PAGES[0][1]);
      await frameStyleProbe(frame, 'phone-chromium');
      assert.equal(await noSideScroll(ppage), true, 'nothing scrolls sideways');
      await hold(ppage, 2500);
      await shot(ppage, '06-phone-viewer-page-1');
      for (const [n, phrase] of BRIEF_PAGES.slice(1)) {
        await caption(ppage, `${2 + n}. Page ${n}: ${phrase}`);
        await showPage(frame, n, phrase);
        await hold(ppage, 2000);
        if (n === 2) await shot(ppage, '07-phone-viewer-page-2');
      }
      await caption(ppage, '7. Back to page 1');
      await showPage(frame, 1, BRIEF_PAGES[0][1]);
      await hold(ppage, 2000);
      assert.equal(await noSideScroll(ppage), true, 'nothing scrolls sideways');
    });
    await check(ppage, 'phone: the supplier scan shows the notice with Download', async () => {
      await caption(ppage, '8. Back, then tap the supplier scan: the notice and its Download');
      await ppage.goBack();
      await ppage.getByRole('link', { name: files.scan.name, exact: true }).first().waitFor({ timeout: 30_000 });
      await hold(ppage, 1000);
      await tapFile(files.scan.name);
      const notice = ppage.locator('[data-pdf-notice="part-missing"]');
      await notice.waitFor({ timeout: 45_000 });
      await notice.getByRole('button', { name: 'Download' }).waitFor();
      assert.equal(await noSideScroll(ppage), true, 'nothing scrolls sideways');
      await hold(ppage, 3000);
      await shot(ppage, '08-phone-notice');
    });
    await check(ppage, 'phone: the notice’s Download saves the whole file', async () => {
      await caption(ppage, '9. Tap Download on the notice: the whole file, exactly as uploaded');
      await hold(ppage, 1000);
      await downloadMatches(ppage, ppage.locator('[data-pdf-notice="part-missing"]').getByRole('button', { name: 'Download' }), files.scan, 'phone-downloaded-supplier-scan.pdf');
      await hold(ppage, 2500);
      // A last visible step: a video's length is its last changed frame, so a final hold alone adds nothing.
      await caption(ppage, '10. Back to the Launch plans drive');
      await ppage.goBack();
      await ppage.getByRole('link', { name: files.brief.name, exact: true }).first().waitFor({ timeout: 30_000 });
      await hold(ppage, 2500);
      await caption(ppage, 'End of the phone journey');
      await hold(ppage, 1500);
    });
    const phoneSession = await phone.storageState();
    await finish(phone, ppage);

    // ---- 3b. WebKit's iPhone 13: a proxy for Safari, not Safari ----
    (summary.notes ??= []).push(
      'iPhone 13 here is Playwright\'s WebKit, a proxy for Safari: real Safari and iOS have not been run (a known limit; '
      + 'the viewer stays off until real hardware passes). It opens the file page directly with the phone\'s session.',
    );
    const webkitBrowser = await webkit.launch({ headless: true });
    try {
      const iphone = await webkitBrowser.newContext({ ...devices['iPhone 13'], storageState: phoneSession });
      const ipage = await iphone.newPage();
      watch(ipage, 'jordan-iphone-webkit');
      try {
        await check(ipage, 'iPhone 13 (WebKit): the brief shows in the viewer and page 2 paints', async () => {
          await openFile(ipage, state.briefId, files.brief.name);
          const frame = await viewerShown(ipage);
          await showPage(frame, 1, BRIEF_PAGES[0][1]);
          await shot(ipage, '09-iphone-webkit-viewer');
          await showPage(frame, 2, BRIEF_PAGES[1][1]);
          await frameStyleProbe(frame, 'iphone-webkit');
        });
      } catch { /* recorded in summary.json */ }
      await iphone.close();
    } finally {
      await webkitBrowser.close();
    }

    // ---- 4. Who must not see it ----
    const refusals = [
      ['riley', 'a member without access to the drive', '10'],
      ['ola', 'someone in another workspace', '11'],
    ];
    for (const [key, who, n] of refusals) {
      const context = await newContext();
      const rpage = await context.newPage();
      watch(rpage, key);
      await check(rpage, `${who} (${fixture.people[key].name}) signs in`, () => signIn(rpage, fixture.people[key].email));
      await check(rpage, `${who} can't open the PDF by its link, and the viewer never loads`, async () => {
        await rpage.goto(`${base}/f/${encodeURIComponent(state.briefId)}`, { waitUntil: 'domcontentloaded' });
        await rpage.getByText('This file isn’t available').waitFor({ timeout: 30_000 });
        assert.equal(await rpage.locator('section[aria-label="Preview"]').count(), 0, 'no preview');
        assert.equal(await rpage.locator('iframe[data-pdf-viewer]').count(), 0, 'no viewer frame');
        assert.equal(await rpage.getByRole('button', { name: 'Download' }).count(), 0, 'no Download');
        assert.deepEqual(viewerRequests.get(key), [], 'nothing under /pdf-viewer/ was asked for');
        await shot(rpage, `${n}-${key}-pdf-refused`);
      });
      await finish(context, rpage);
    }
    record('no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
    const consoleLeft = withoutScreenshotToolStyle(consoleErrors);
    record('no console errors (the app and the viewer frame)', consoleLeft.length === 0, consoleLeft.join(' | ').slice(0, 800) || undefined);
  } else {
    // ---- 5. The viewer switch OFF (files still on) ----
    const off = await newContext({ storageState: state.storage });
    const opage = await off.newPage();
    watch(opage, 'jordan-off');
    await check(opage, 'switched off: the API says the PDF viewer is off', async () => {
      await opage.goto(`${base}/drive/${fixture.launchDriveId}`, { waitUntil: 'domcontentloaded' });
      const caps = await capabilities(opage);
      assert.equal(caps.files_enabled, true, 'files stay on');
      assert.equal(caps.pdf_viewer, false, 'the viewer is off');
    });
    await check(opage, 'switched off: the PDF shows the normal download card and the viewer never loads', async () => {
      await openFile(opage, state.briefId, files.brief.name);
      await opage.getByText(OFF_CARD).waitFor({ timeout: 30_000 });
      assert.equal(await opage.locator('iframe[data-pdf-viewer]').count(), 0, 'no viewer frame');
      await opage.waitForTimeout(2000);
      assert.deepEqual(viewerRequests.get('jordan-off'), [], 'nothing under /pdf-viewer/ was asked for');
      await shot(opage, '12-switch-off-download-card');
    });
    await check(opage, 'switched off: the card’s Download saves the brief', async () => {
      await downloadMatches(opage, opage.locator('section[aria-label="Preview"]').getByRole('button', { name: 'Download' }), files.brief, 'switch-off-downloaded-brief.pdf');
    });
    await finish(off, opage);
    record('switched off: no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
    const consoleLeft = withoutScreenshotToolStyle(consoleErrors);
    record('switched off: no console errors', consoleLeft.length === 0, consoleLeft.join(' | ').slice(0, 800) || undefined);
  }
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  if (cspViolations.length) (summary.notes ??= []).push(`[${phase}] CSP violations and frame <style> diagnostics (log only): ${cspViolations.join(' | ').slice(0, 8000)}`);
  if (toolLimit.length) (summary.notes ??= []).push(`[${phase}] evidence-tool limit, set aside from the console check: Playwright 1.64.1's WebKit screenshot adds <style>body {}</style> to every frame (screenshotter inPagePrepareForScreenshots, syncAnimations), and the viewer frame's CSP refuses it: ${toolLimit.join(' | ').slice(0, 1500)}`);
  if (expected4xx.length) (summary.notes ??= []).push(`[${phase}] the browser's own 4xx console lines (refusals): ${expected4xx.join(' | ').slice(0, 1500)}`);
  // Checked even when a journey stopped early: the server's own log of this phase.
  const logged = await serverErrors();
  record(`${phase === 'off' ? 'switched off: ' : ''}the API logged no 5xx response (api-${phase}.log)`, logged.length === 0,
    logged.join(' | ').slice(0, 1500) || undefined);
  if (phase === 'on') await writeFile(statePath, JSON.stringify({ ...state }, null, 2));
  summary.passed = summary.checks.filter((c) => c.pass).length;
  summary.failed = summary.checks.filter((c) => !c.pass).length;
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
}
if (failed > 0 || exitCode !== 0) process.exit(1);
