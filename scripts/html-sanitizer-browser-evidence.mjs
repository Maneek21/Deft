// Evidence pack for #805: the HTML sanitizer keeps chat and standup formatting exactly as before, opens links to
// other sites in a new tab with no opener, and keeps in-app links and mentions in the same tab. CI only (see
// .github/workflows/html-sanitizer-evidence.yml). Made-up workspace and people, disposable database.
//
//   node scripts/html-sanitizer-browser-evidence.mjs --phase=master
//     The web app runs with master's apps/web/src/lib/sanitize.ts. At 1280 light and 390 dark: the #general message
//     (bold, a list, a quote, a code block, an @mention, a task chip and two links) and the Daily standup card are
//     captured as full-viewport PNGs and element crops. Link attributes and computed styles are recorded.
//
//   node scripts/html-sanitizer-browser-evidence.mjs --phase=pr805
//     The web app runs with #805's sanitize.ts, against the same database rows and the same API process. The same
//     captures are made, then each master/#805 PNG pair is compared pixel by pixel in a canvas (the message and
//     standup content crops must differ by 0 pixels). Then, recorded on one continuous video per size: the link to
//     another site opens in a new tab with window.opener === null, and the in-app link and the @mention navigate in
//     the same tab with no new tab.
//
// Writes PNGs, laptop-1280-light.webm, phone-390-dark.webm, summary.json (every check, pass or fail), failures/*.
import { readFile, mkdir, writeFile, stat, appendFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const PHASE = process.argv.find((arg) => arg.startsWith('--phase='))?.slice('--phase='.length);
if (PHASE !== 'master' && PHASE !== 'pr805') throw new Error('Pass --phase=master or --phase=pr805');
const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const outside = new URL(fixture.outsideUrl);
const HOLD_MS = 2_000;
const MIN_VIDEO_SECONDS = 30;
const PAD_TO_SECONDS = 34;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const RECORD = PHASE === 'pr805';

const SIZES = [
  { key: '1280-light', video: 'laptop-1280-light', phone: false, theme: 'light', viewport: { width: 1280, height: 800 }, scale: 1 },
  { key: '390-dark', video: 'phone-390-dark', phone: true, theme: 'dark', viewport: { width: 390, height: 844 }, scale: 2 },
];

await mkdir(path.join(output, 'failures'), { recursive: true });
const httpLog = path.join(output, `http-4xx-5xx-${PHASE}.log`);
const checks = [];
const videos = [];
const pageErrors = [];
const consoleErrors = [];
const http5xx = [];
const standupGenerateCalls = [];
const outsideHits = [];
const phaseData = { linkAttributes: {}, computedStyles: {}, styleAttributes: {}, boxes: {}, overflow: {}, files: {} };
const navigation = { outsideLink: {}, inAppLink: {}, mention: {} };
let current = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// ---- The other site: a plain local page on 127.0.0.1, a different origin from the app on localhost ---------------
const PRINT_SPEC_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Print specification</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f6f3ee;color:#1f2933}main{max-width:640px;margin:0 auto;padding:32px 20px}
h1{font-size:24px;margin:0 0 4px}p{color:#52606d;margin:0 0 20px}table{border-collapse:collapse;width:100%;background:#fff;border-radius:8px}
td{padding:10px 14px;border-bottom:1px solid #e4e7eb}td:first-child{font-weight:600;width:40%}</style></head>
<body><main><h1>Print specification</h1><p>Harbor Ridge Press, autumn catalog. A separate site from the workspace.</p>
<table><tr><td>Trim size</td><td>8.5 x 11 in</td></tr><tr><td>Bleed</td><td>0.125 in</td></tr>
<tr><td>Paper</td><td>100 lb gloss</td></tr><tr><td>Binding</td><td>Perfect bound</td></tr></table></main></body></html>`;

const outsideServer = http.createServer((req, res) => {
  const status = req.url?.startsWith(outside.pathname) ? 200 : 404;
  outsideHits.push({ path: req.url, status, phase: PHASE, at: new Date().toISOString() });
  res.writeHead(status, { 'content-type': status === 200 ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(status === 200 ? PRINT_SPEC_PAGE : 'Not found');
});
await new Promise((resolve, reject) => {
  outsideServer.once('error', reject);
  outsideServer.listen(Number(outside.port), outside.hostname, resolve);
});

// ---- Recording checks ------------------------------------------------------------------------------------------
async function writePhaseSummary() {
  await writeFile(path.join(output, `summary-${PHASE}.json`), JSON.stringify({
    phase: PHASE, checks, videos, pageErrors, consoleErrors, http5xx, standupGenerateCalls, outsideHits, navigation, ...phaseData,
  }, null, 2));
}

const paintCaption = ({ text, small }) => {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = 'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:2147483647;max-width:92vw;'
      + 'padding:8px 16px;border-radius:10px;background:rgba(17,24,39,.94);color:#fff;pointer-events:none;text-align:center;'
      + 'font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-weight:600;line-height:1.3;box-shadow:0 4px 14px rgba(0,0,0,.35)';
    document.body.appendChild(bar);
  }
  bar.style.fontSize = small ? '12px' : '16px';
  bar.style.visibility = 'visible';
  bar.textContent = text;
};
const caption = (handle, text, page = handle.page) => page.evaluate(paintCaption, { text: `${handle.size.key} · ${text}`, small: handle.size.phone }).catch(() => {});
const showCaption = (page, shown) => page.evaluate((visible) => {
  const bar = document.getElementById('evidence-caption');
  if (bar) bar.style.visibility = visible ? 'visible' : 'hidden';
}, shown).catch(() => {});

/** A full-viewport PNG with the caption bar hidden. */
async function shot(handle, file, page = handle.page) {
  await sleep(700);
  await showCaption(page, false);
  await page.screenshot({ path: path.join(output, file), fullPage: false, animations: 'disabled', caret: 'hide' });
  await showCaption(page, true);
  current?.screenshots.push(file);
  return file;
}

/** An element-scoped PNG with the caption bar hidden and the pointer parked away from the content. */
async function crop(handle, locator, file) {
  const { page } = handle;
  await page.mouse.move(0, 0).catch(() => {});
  await locator.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(700);
  await showCaption(page, false);
  await locator.screenshot({ path: path.join(output, file), animations: 'disabled', caret: 'hide' });
  await showCaption(page, true);
  current?.screenshots.push(file);
  return file;
}

/** One asserted step. Records pass or fail and never throws. */
async function check(area, title, handle, run, { hold = HOLD_MS } = {}) {
  const entry = { id: checks.length + 1, phase: PHASE, size: handle?.size.key ?? null, area, title, status: 'pass', screenshots: [] };
  current = entry;
  const started = Date.now();
  try {
    if (handle) {
      handle.step += 1;
      await caption(handle, `${PHASE === 'master' ? 'master' : '#805'} · ${handle.step}. ${title}`);
    }
    const detail = await run();
    if (detail !== undefined && detail !== null && detail !== '') entry.detail = detail;
    if (handle && RECORD) await sleep(hold);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error).slice(0, 1500);
    if (handle) {
      const stem = path.join(output, 'failures', `${PHASE}-${String(entry.id).padStart(2, '0')}-${slug(title)}`);
      try {
        await handle.page.screenshot({ path: `${stem}.png`, fullPage: true });
        const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '[no body text]');
        await writeFile(`${stem}.txt`, `URL: ${handle.page.url()}\nERROR: ${entry.error}\n\n${text.slice(0, 8_000)}`);
      } catch { /* the failure itself is already recorded */ }
    }
  }
  entry.ms = Date.now() - started;
  current = null;
  checks.push(entry);
  await writePhaseSummary();
  console.log(`${entry.status === 'pass' ? 'PASS' : 'FAIL'} [${PHASE}/${entry.size ?? '-'}/${area}] ${title}${entry.error ? ` :: ${entry.error.split('\n')[0]}` : ''}`);
  return entry.status === 'pass';
}

// ---- Browser contexts ------------------------------------------------------------------------------------------
const browser = await chromium.launch({ headless: true, slowMo: RECORD ? 120 : 0 });

function watch(page, handle) {
  page.on('pageerror', (error) => pageErrors.push({ phase: PHASE, size: handle.size.key, url: page.url(), message: String(error.message).slice(0, 400) }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text().replace(/\s+/g, ' ').slice(0, 400);
    const known = consoleErrors.find((e) => e.size === handle.size.key && e.text === text);
    if (known) known.count += 1; else consoleErrors.push({ phase: PHASE, size: handle.size.key, text, count: 1 });
  });
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/dashboard/standup') {
      standupGenerateCalls.push({ size: handle.size.key, url: request.url() });
    }
  });
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const line = `${PHASE} ${handle.size.key} HTTP ${response.status()} ${response.request().method()} ${response.url().split('?')[0]}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) http5xx.push(line.trim());
  });
}

async function openContext(size) {
  const context = await browser.newContext({
    viewport: size.viewport,
    deviceScaleFactor: size.scale,
    ...(size.phone ? { isMobile: true, hasTouch: true } : {}),
    colorScheme: size.theme,
    timezoneId: 'UTC',
    locale: 'en-US',
    reducedMotion: 'reduce',
    ...(RECORD ? { recordVideo: { dir: path.join(output, 'videos-raw', size.video), size: size.viewport } } : {}),
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage unavailable */ } }, size.theme);
  context.setDefaultTimeout(20_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { size, context, page, step: 0, openedAt: Date.now(), signedIn: false };
  watch(page, handle);
  context.on('page', (opened) => { if (opened !== page) watch(opened, handle); });
  return handle;
}

function videoSeconds(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return out.split('\n').map(Number).filter(Number.isFinite).reduce((max, t) => Math.max(max, t), 0);
}

async function closeContext(handle) {
  const recording = RECORD ? handle.page.video() : null;
  const wallSeconds = Math.round((Date.now() - handle.openedAt) / 100) / 10;
  await handle.context.close().catch(() => {});
  if (!recording) return;
  const file = `${handle.size.video}.webm`;
  const target = path.join(output, file);
  const entry = { file, size: handle.size.key, steps: handle.step, wallSeconds };
  videos.push(entry);
  await check('video', `${file} is saved, under 10 MB and at least ${MIN_VIDEO_SECONDS} s long`, null, async () => {
    await recording.saveAs(target);
    await recording.delete().catch(() => {});
    let bytes = (await stat(target)).size;
    if (bytes >= MAX_VIDEO_BYTES) {
      // Playwright records at a near-constant rate, so a held frame still costs; VP9 keeps the same frames smaller.
      entry.recordedMegabytes = Math.round(bytes / 104_857.6) / 10;
      const smaller = target.replace(/\.webm$/, '.vp9.webm');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', target, '-an', '-c:v', 'libvpx-vp9', '-crf', '36', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', smaller]);
      await rename(smaller, target);
      bytes = (await stat(target)).size;
      entry.reencoded = 'VP9';
    }
    entry.megabytes = Math.round(bytes / 104_857.6) / 10;
    entry.seconds = Math.round(videoSeconds(target) * 10) / 10;
    assert.ok(bytes < MAX_VIDEO_BYTES, `${entry.megabytes} MB`);
    assert.ok(entry.seconds >= MIN_VIDEO_SECONDS, `${entry.seconds} s`);
    return `${entry.megabytes} MB, ${entry.seconds} s${entry.reencoded ? ` (re-encoded as VP9 from ${entry.recordedMegabytes} MB)` : ''}`;
  });
}

// ---- Steps -----------------------------------------------------------------------------------------------------
const generalUrl = `${base}/chat?space=${fixture.generalSpaceId}`;
const visibleFirst = (locator) => locator.filter({ visible: true }).first();
const messageRow = (page) => visibleFirst(page.locator(`[data-message-id="${fixture.messageId}"]`));
const messageContent = (page) => messageRow(page).locator('.message-content').first();
// The block that holds the message body (a div with white-space: pre-wrap around the .message-content span).
const messageBlock = (page) => messageContent(page).locator('xpath=..');
const standupDialog = (page) => page.locator('[role="dialog"][aria-labelledby="dashboard-standup-title"]');
const standupBody = (page) => standupDialog(page).locator(':scope > div').nth(1).locator(':scope > div').first();

async function signIn(handle) {
  const { page } = handle;
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
  await page.locator('#login-email').fill(fixture.owner.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert.ok(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 150_000 });
  handle.signedIn = true;
}

async function openGeneral(handle) {
  const { page } = handle;
  await page.goto(generalUrl, { waitUntil: 'domcontentloaded' });
  await messageContent(page).getByText('Autumn catalog proofs are ready').first().waitFor({ timeout: 120_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

const linkAttrs = (locator) => locator.evaluate((a) => ({
  text: a.textContent, href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), style: a.getAttribute('style'),
}));
const computed = (locator, props) => locator.evaluate((el, names) => {
  const cs = getComputedStyle(el);
  return Object.fromEntries(names.map((n) => [n, cs.getPropertyValue(n)]));
}, props);
const noOverflow = (page) => page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));

async function captureMessage(handle) {
  const { page, size } = handle;
  const key = size.key;
  const content = () => messageContent(page);
  const ok = await check('chat', 'Open #general and find the formatted message', handle, () => openGeneral(handle));
  if (!ok) return;
  await check('chat', 'The message shows all 7 formatting elements', handle, async () => {
    const c = content();
    assert.equal(await c.locator('strong').first().innerText(), 'Autumn catalog proofs are ready');
    assert.deepEqual((await c.locator('ul > li').allInnerTexts()).map((t) => t.trim()), ['Cover proof with the new harbor photo', 'Interior proof, pages 1 to 48']);
    assert.equal((await c.locator('blockquote').innerText()).trim(), 'Please keep the spine text at the agreed size.');
    const code = await c.locator('pre code').innerText();
    assert.ok(code.includes('trim size   8.5 x 11 in') && code.includes('paper       100 lb gloss'), code);
    assert.equal((await c.locator(`a[data-mention-id="${fixture.devon.id}"]`).innerText()).trim(), '@Devon Cho');
    assert.equal((await c.locator(`a[href="/tasks?task=${fixture.taskKey}"]`).filter({ hasText: /^HRP-1$/ }).innerText()).trim(), fixture.taskKey);
    assert.equal(await c.getByRole('link', { name: 'External print specification' }).getAttribute('href'), fixture.outsideUrl);
    assert.equal(await c.getByRole('link', { name: 'Autumn catalog board' }).getAttribute('href'), fixture.inAppHref);
    return 'bold, list, quote, code block, @mention, task chip HRP-1, outside link, in-app link';
  });
  await check('chat', 'Record link attributes and computed styles', handle, async () => {
    const c = content();
    const links = {
      mention: await linkAttrs(c.locator(`a[data-mention-id="${fixture.devon.id}"]`)),
      taskChip: await linkAttrs(c.locator(`a[href="/tasks?task=${fixture.taskKey}"]`).filter({ hasText: /^HRP-1$/ })),
      outsideLink: await linkAttrs(c.getByRole('link', { name: 'External print specification' })),
      inAppLink: await linkAttrs(c.getByRole('link', { name: 'Autumn catalog board' })),
    };
    phaseData.linkAttributes[key] = links;
    phaseData.computedStyles[`${key}-message`] = {
      list: await computed(c.locator('ul'), ['list-style-type', 'padding-left', 'margin-top', 'margin-bottom']),
      quote: await computed(c.locator('blockquote'), ['border-left-width', 'border-left-style', 'border-left-color', 'padding-left', 'color']),
      code: await computed(c.locator('pre'), ['background-color', 'border-top-left-radius', 'padding-top', 'padding-left', 'font-family', 'font-size', 'line-height', 'overflow-x']),
      mention: await computed(c.locator(`a[data-mention-id="${fixture.devon.id}"]`), ['background-color', 'color', 'text-decoration-line', 'font-size']),
      taskChip: await computed(c.locator(`a[href="/tasks?task=${fixture.taskKey}"]`).filter({ hasText: /^HRP-1$/ }), ['background-color', 'color', 'text-decoration-line']),
      outsideLink: await computed(c.getByRole('link', { name: 'External print specification' }), ['color', 'text-decoration-line']),
      inAppLink: await computed(c.getByRole('link', { name: 'Autumn catalog board' }), ['color', 'text-decoration-line']),
    };
    phaseData.styleAttributes[`${key}-message`] = await c.evaluate((el) => [...el.querySelectorAll('[style]')].map((n) => `${n.tagName.toLowerCase()}: ${n.getAttribute('style')}`));
    if (PHASE === 'pr805') {
      assert.equal(links.outsideLink.target, '_blank', 'the link to another site opens a new tab');
      assert.ok(/\bnoopener\b/.test(links.outsideLink.rel ?? '') && /\bnoreferrer\b/.test(links.outsideLink.rel ?? ''), `rel=${links.outsideLink.rel}`);
      assert.equal(links.inAppLink.target, null, 'the in-app link has no target');
      assert.equal(links.mention.target, null, 'the mention has no target');
      assert.equal(links.taskChip.target, null, 'the task chip has no target');
    }
    return Object.fromEntries(Object.entries(links).map(([name, a]) => [name, { href: a.href, target: a.target, rel: a.rel }]));
  });
  await check('chat', 'Capture the message (element crop and full viewport)', handle, async () => {
    const block = messageBlock(page);
    const cropFile = await crop(handle, block, `${PHASE}-crop-${key}-general-message.png`);
    phaseData.boxes[`${key}-general-message`] = await block.boundingBox();
    const viewFile = await shot(handle, `${PHASE}-${key}-general-message.png`);
    phaseData.files[`${key}-general-message`] = { crop: cropFile, viewport: viewFile };
    return `${cropFile}, ${viewFile}`;
  });
  await check('layout', 'No horizontal overflow on the chat page', handle, async () => {
    const o = await noOverflow(page);
    phaseData.overflow[`${key}-chat`] = o;
    assert.ok(o.scrollWidth <= o.innerWidth + 1, `scrollWidth ${o.scrollWidth} > innerWidth ${o.innerWidth}`);
    return `${o.scrollWidth} <= ${o.innerWidth}`;
  });
}

async function captureStandup(handle) {
  const { page, size } = handle;
  const key = size.key;
  const ok = await check('standup', 'Open the dashboard with today\'s standup loaded', handle, async () => {
    const dashboard = page.waitForResponse((res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/dashboard', { timeout: 150_000 });
    await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
    const res = await dashboard;
    assert.ok(res.ok(), `GET /api/dashboard answered ${res.status()}`);
    const body = await res.json();
    assert.ok(body?.standup?.summary?.includes('Harbor Ridge Press standup'), 'the dashboard returns today\'s seeded standup');
    await visibleFirst(page.getByRole('button', { name: 'Standup', exact: true })).waitFor({ timeout: 60_000 });
    await sleep(1_500);
    return `standup dated ${body.standup.date}`;
  });
  if (!ok) return;
  await check('standup', 'Open the Daily standup card', handle, async () => {
    await visibleFirst(page.getByRole('button', { name: 'Standup', exact: true })).click();
    await standupDialog(page).waitFor({ timeout: 30_000 });
    await standupBody(page).locator('h2').waitFor({ timeout: 30_000 });
    assert.equal(standupGenerateCalls.filter((c) => c.size === key).length, 0, 'the seeded standup is shown, not a new one generated');
  });
  await check('standup', 'The card shows headings, bullets, numbered items, a quote, bold, italic and inline code', handle, async () => {
    const b = standupBody(page);
    assert.equal((await b.locator('h2').innerText()).trim(), 'Harbor Ridge Press standup');
    assert.deepEqual((await b.locator('h3').allInnerTexts()).map((t) => t.trim()), ['Done yesterday', 'Today']);
    assert.equal(await b.locator('ul').count(), 2);
    assert.equal(await b.locator('li').count(), 4);
    assert.deepEqual((await b.locator('strong').allInnerTexts()).map((t) => t.trim()), ['Cover proof', 'interior proof']);
    assert.deepEqual((await b.locator('em').allInnerTexts()).map((t) => t.trim()), ['Devon Cho', 'paper stock']);
    assert.equal((await b.locator('code').innerText()).trim(), 'catalog-v3.pdf');
    assert.equal((await b.locator('blockquote').innerText()).trim(), 'The print run is on track for the autumn catalog.');
    phaseData.computedStyles[`${key}-standup`] = {
      h2: await computed(b.locator('h2'), ['font-size', 'font-weight', 'margin-top', 'margin-bottom']),
      h3: await computed(b.locator('h3').first(), ['font-size', 'font-weight', 'margin-top', 'margin-bottom']),
      list: await computed(b.locator('ul').first(), ['list-style-type', 'padding-left', 'margin-top', 'margin-bottom']),
      quote: await computed(b.locator('blockquote'), ['border-left-width', 'border-left-style', 'border-left-color', 'padding-left', 'margin-top']),
    };
    phaseData.styleAttributes[`${key}-standup`] = await b.evaluate((el) => [...el.querySelectorAll('[style]')].map((n) => `${n.tagName.toLowerCase()}: ${n.getAttribute('style')}`));
  });
  await check('standup', 'Capture the card (element crops and full viewport)', handle, async () => {
    const contentFile = await crop(handle, standupBody(page), `${PHASE}-crop-${key}-standup-content.png`);
    const cardFile = await crop(handle, standupDialog(page), `${PHASE}-crop-${key}-standup-card.png`);
    phaseData.boxes[`${key}-standup-content`] = await standupBody(page).boundingBox();
    phaseData.boxes[`${key}-standup-card`] = await standupDialog(page).boundingBox();
    const viewFile = await shot(handle, `${PHASE}-${key}-standup-card.png`);
    phaseData.files[`${key}-standup`] = { contentCrop: contentFile, cardCrop: cardFile, viewport: viewFile };
    return `${contentFile}, ${cardFile}, ${viewFile}`;
  });
  await check('layout', 'No horizontal overflow on the dashboard with the card open', handle, async () => {
    const o = await noOverflow(page);
    phaseData.overflow[`${key}-dashboard`] = o;
    assert.ok(o.scrollWidth <= o.innerWidth + 1, `scrollWidth ${o.scrollWidth} > innerWidth ${o.innerWidth}`);
    return `${o.scrollWidth} <= ${o.innerWidth}`;
  });
  await check('standup', 'Close the card', handle, async () => {
    await visibleFirst(page.getByRole('button', { name: 'Close daily standup' })).click();
    await standupDialog(page).waitFor({ state: 'hidden' });
  }, { hold: 800 });
}

async function linkJourneys(handle) {
  const { page, context, size } = handle;
  const key = size.key;
  const content = () => messageContent(page);

  await check('outside-link', 'Back in #general before the link clicks', handle, async () => {
    await openGeneral(handle);
    assert.equal(context.pages().length, 1, 'one tab open');
  }, { hold: 1_000 });

  await check('outside-link', 'Click "External print specification": a new tab opens with no opener', handle, async () => {
    assert.equal(context.pages().length, 1, 'one tab before the click');
    const link = content().getByRole('link', { name: 'External print specification' });
    await link.scrollIntoViewIfNeeded();
    const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 30_000 }), link.click()]);
    await popup.waitForLoadState('domcontentloaded');
    const popupUrl = popup.url();
    assert.equal(new URL(popupUrl).origin, outside.origin, `new tab at ${popupUrl}`);
    const openerIsNull = await popup.evaluate(() => window.opener === null);
    assert.equal(openerIsNull, true, 'window.opener is null in the new tab');
    assert.equal(context.pages().length, 2, 'exactly one new tab');
    const originalTab = page.url();
    assert.equal(new URL(originalTab).searchParams.get('space'), fixture.generalSpaceId, 'the workspace tab stays on #general');
    const served = outsideHits.filter((h) => h.path?.startsWith(outside.pathname) && h.status === 200).length;
    assert.ok(served >= 1, 'the other site answered 200');
    navigation.outsideLink[key] = { url: popupUrl, openedInNewTab: true, openerIsNull, originalTabUrl: originalTab, served200: served };
    await caption(handle, `New tab opened at ${outside.host}${outside.pathname} · window.opener === null`);
    await popup.bringToFront();
    await popup.getByRole('heading', { name: 'Print specification' }).waitFor();
    await shot(handle, `pr805-${key}-outside-link-new-tab.png`, popup);
    await sleep(1_500);
    await popup.close();
    await page.bringToFront();
    assert.equal(context.pages().length, 1, 'back to one tab after closing the new tab');
    return navigation.outsideLink[key];
  }, { hold: 2_500 });

  await check('in-app-link', 'Click "Autumn catalog board": the task opens in the same tab', handle, async () => {
    assert.equal(context.pages().length, 1, 'one tab before the click');
    let opened = 0;
    const count = () => { opened += 1; };
    context.on('page', count);
    try {
      const link = content().getByRole('link', { name: 'Autumn catalog board' });
      await link.scrollIntoViewIfNeeded();
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/tasks' && url.searchParams.get('task') === fixture.taskKey, { timeout: 150_000 }),
        link.click(),
      ]);
      await visibleFirst(page.getByText(fixture.taskTitle)).waitFor({ timeout: 120_000 });
      await sleep(1_000);
    } finally { context.off('page', count); }
    assert.equal(opened, 0, 'no new tab opened');
    assert.equal(context.pages().length, 1, 'still one tab');
    navigation.inAppLink[key] = { url: page.url(), sameTab: true, pagesAfterClick: context.pages().length };
    await shot(handle, `pr805-${key}-in-app-link-same-tab.png`);
    return navigation.inAppLink[key];
  }, { hold: 2_500 });

  await check('mention', 'Back to #general', handle, async () => {
    await openGeneral(handle);
    assert.equal(context.pages().length, 1, 'one tab');
  }, { hold: 1_000 });

  await check('mention', 'Click @Devon Cho: Devon\'s direct messages open in the same tab', handle, async () => {
    assert.equal(context.pages().length, 1, 'one tab before the click');
    let opened = 0;
    const count = () => { opened += 1; };
    context.on('page', count);
    try {
      const mention = content().locator(`a[data-mention-id="${fixture.devon.id}"]`);
      await mention.scrollIntoViewIfNeeded();
      await Promise.all([
        page.waitForURL((url) => url.pathname === '/chat' && url.searchParams.get('space') === fixture.dmSpaceId, { timeout: 150_000 }),
        mention.click(),
      ]);
      await visibleFirst(page.getByText(fixture.dmMessageText)).waitFor({ timeout: 120_000 });
      await sleep(1_000);
    } finally { context.off('page', count); }
    assert.equal(opened, 0, 'no new tab opened');
    assert.equal(context.pages().length, 1, 'still one tab');
    navigation.mention[key] = { url: page.url(), sameTab: true, pagesAfterClick: context.pages().length };
    await shot(handle, `pr805-${key}-mention-same-tab.png`);
    return navigation.mention[key];
  }, { hold: 2_500 });
}

// ---- Pixel comparison (pr805 phase) ----------------------------------------------------------------------------
async function comparePngs(diffPage, fileA, fileB, rect, scale, diffName) {
  const a = (await readFile(path.join(output, fileA))).toString('base64');
  const b = (await readFile(path.join(output, fileB))).toString('base64');
  const result = await diffPage.evaluate(async ({ a, b, rect, scale }) => {
    const load = async (data) => { const img = new Image(); img.src = `data:image/png;base64,${data}`; await img.decode(); return img; };
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    if (ia.naturalWidth !== ib.naturalWidth || ia.naturalHeight !== ib.naturalHeight) {
      return { sameSize: false, sizeA: [ia.naturalWidth, ia.naturalHeight], sizeB: [ib.naturalWidth, ib.naturalHeight] };
    }
    const w = ia.naturalWidth;
    const h = ia.naturalHeight;
    const read = (img) => {
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h).data;
    };
    const da = read(ia);
    const db = read(ib);
    const mask = document.createElement('canvas');
    mask.width = w; mask.height = h;
    const mctx = mask.getContext('2d');
    mctx.drawImage(ib, 0, 0);
    mctx.fillStyle = 'rgba(255,255,255,0.75)';
    mctx.fillRect(0, 0, w, h);
    const r = rect ? {
      x0: Math.floor(rect.x * scale), y0: Math.floor(rect.y * scale),
      x1: Math.ceil((rect.x + rect.width) * scale), y1: Math.ceil((rect.y + rect.height) * scale),
    } : null;
    let diffPixels = 0;
    let insideRect = 0;
    let minX = w; let minY = h; let maxX = -1; let maxY = -1;
    mctx.fillStyle = 'rgb(220,0,0)';
    for (let i = 0, p = 0; i < da.length; i += 4, p += 1) {
      if (da[i] === db[i] && da[i + 1] === db[i + 1] && da[i + 2] === db[i + 2] && da[i + 3] === db[i + 3]) continue;
      diffPixels += 1;
      const x = p % w;
      const y = (p - x) / w;
      if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      if (r && x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) insideRect += 1;
      mctx.fillRect(x, y, 1, 1);
    }
    return {
      sameSize: true, width: w, height: h, totalPixels: w * h, diffPixels,
      diffBox: diffPixels ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
      ...(r ? { elementRectPixels: r, diffPixelsInsideElement: insideRect } : {}),
      mask: diffPixels ? mask.toDataURL('image/png') : null,
    };
  }, { a, b, rect, scale });
  if (result.mask) {
    await writeFile(path.join(output, diffName), Buffer.from(result.mask.split(',')[1], 'base64'));
    result.diffImage = diffName;
  }
  delete result.mask;
  return result;
}

async function pixelDiffs(masterData) {
  const results = [];
  if (!masterData) {
    await check('pixel-diff', 'master captures are available', null, async () => { throw new Error('summary-master.json is missing; the master pass did not run'); });
    return results;
  }
  const diffContext = await browser.newContext();
  const diffPage = await diffContext.newPage();
  await diffPage.setContent('<!doctype html><title>pixel diff</title>');
  try {
    for (const size of SIZES) {
      const key = size.key;
      const pairs = [
        { name: `crop-${key}-general-message`, what: 'message content (element crop)', master: `master-crop-${key}-general-message.png`, pr805: `pr805-crop-${key}-general-message.png`, mustBeZero: true },
        { name: `crop-${key}-standup-content`, what: 'standup content (element crop)', master: `master-crop-${key}-standup-content.png`, pr805: `pr805-crop-${key}-standup-content.png`, mustBeZero: true },
        { name: `crop-${key}-standup-card`, what: 'whole standup dialog (element crop)', master: `master-crop-${key}-standup-card.png`, pr805: `pr805-crop-${key}-standup-card.png`, mustBeZero: false },
        { name: `${key}-general-message`, what: '#general full viewport', master: `master-${key}-general-message.png`, pr805: `pr805-${key}-general-message.png`, mustBeZero: false, box: `${key}-general-message` },
        { name: `${key}-standup-card`, what: 'dashboard with the standup open, full viewport', master: `master-${key}-standup-card.png`, pr805: `pr805-${key}-standup-card.png`, mustBeZero: false, box: `${key}-standup-content` },
      ];
      for (const pair of pairs) {
        const title = `Pixel diff, ${key}: ${pair.what}${pair.mustBeZero ? ' is 0' : ' (recorded)'}`;
        await check('pixel-diff', title, null, async () => {
          assert.ok(existsSync(path.join(output, pair.master)), `${pair.master} is missing`);
          assert.ok(existsSync(path.join(output, pair.pr805)), `${pair.pr805} is missing`);
          // Full-viewport pairs also count the differing pixels inside the element's box (master's box; the
          // #805 box is recorded alongside).
          const rect = pair.box ? masterData.boxes?.[pair.box] ?? null : null;
          const diff = await comparePngs(diffPage, pair.master, pair.pr805, rect, size.scale, `diff-${pair.name}.png`);
          const entry = { ...pair, ...diff, masterBox: rect, pr805Box: pair.box ? phaseData.boxes[pair.box] ?? null : null };
          if (diff.sameSize && diff.diffPixels > 0 && !pair.mustBeZero) {
            entry.explanation = pair.box
              ? (diff.diffPixelsInsideElement === 0
                ? 'Every differing pixel lies outside the message or card box: live parts of the page (presence, greeting, relative times, the caret or loading state) that changed between the two passes. Inside the box: 0.'
                : 'Some differing pixels are inside the element box; see the diff image and the element-crop comparison above.')
              : 'The dialog has rounded corners, so its crop includes a few pixels of the blurred dashboard behind it, which carries live content. The content crop inside the dialog is compared separately.';
          }
          results.push(entry);
          assert.ok(diff.sameSize, `sizes differ: master ${diff.sizeA} vs #805 ${diff.sizeB}`);
          if (pair.mustBeZero) assert.equal(diff.diffPixels, 0, `${diff.diffPixels} of ${diff.totalPixels} pixels differ (see diff-${pair.name}.png)`);
          return `${diff.diffPixels} of ${diff.totalPixels} pixels differ${pair.box ? `; inside the element box: ${diff.diffPixelsInsideElement ?? 'n/a'}` : ''}`;
        });
      }
    }
  } finally {
    await diffContext.close().catch(() => {});
  }
  return results;
}

// ---- Run -------------------------------------------------------------------------------------------------------
let pixelResults = [];
let masterData = null;
try {
  for (const size of SIZES) {
    const handle = await openContext(size);
    try {
      const signedIn = await check('sign-in', 'Lina Ortega signs in', handle, () => signIn(handle));
      if (signedIn) {
        await captureMessage(handle);
        await captureStandup(handle);
        if (PHASE === 'pr805') await linkJourneys(handle);
      }
      if (RECORD) {
        const elapsed = (Date.now() - handle.openedAt) / 1000;
        if (elapsed < PAD_TO_SECONDS) {
          await caption(handle, `#805 · ${size.key} done: formatting unchanged, outside link in a new tab, in-app links in the same tab`);
          await sleep((PAD_TO_SECONDS - elapsed) * 1000);
        }
      }
    } finally {
      await closeContext(handle);
    }
  }
  await check('page', 'No uncaught page errors and no 5xx answers', null, async () => {
    assert.deepEqual(pageErrors, [], JSON.stringify(pageErrors).slice(0, 1200));
    assert.deepEqual(http5xx, [], http5xx.join('\n').slice(0, 1200));
  });
  if (PHASE === 'pr805') {
    const masterFile = path.join(output, 'summary-master.json');
    masterData = existsSync(masterFile) ? JSON.parse(await readFile(masterFile, 'utf8')) : null;
    pixelResults = await pixelDiffs(masterData);
    await check('fidelity', 'Computed styles of every formatted element match master', null, async () => {
      assert.ok(masterData?.computedStyles, 'master pass data is missing');
      const mine = phaseData.computedStyles;
      const theirs = masterData.computedStyles;
      assert.deepEqual(Object.keys(mine).sort(), Object.keys(theirs).sort(), 'the same element groups were captured');
      for (const group of Object.keys(mine)) assert.deepEqual(mine[group], theirs[group], group);
      return `${Object.keys(mine).length} element groups compared: ${Object.keys(mine).join(', ')}`;
    });
  }
} finally {
  await writePhaseSummary();
  await browser.close().catch(() => {});
  await new Promise((resolve) => outsideServer.close(resolve));
  if (RECORD) await rm(path.join(output, 'videos-raw'), { recursive: true, force: true }).catch(() => {});
}

if (PHASE === 'pr805') {
  const masterChecks = masterData?.checks ?? [];
  const all = [...masterChecks, ...checks];
  const failed = all.filter((c) => c.status === 'fail').length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    feature: 'html-sanitizer-links-805',
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    masterSha: process.env.DEFT_EVIDENCE_MASTER_SHA || null,
    sanitizeFiles: {
      master: process.env.DEFT_EVIDENCE_MASTER_SANITIZE_SHA256 || null,
      pr805: process.env.DEFT_EVIDENCE_PR805_SANITIZE_SHA256 || null,
    },
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    totals: { checks: all.length, passed: all.length - failed, failed },
    allPassed: failed === 0 && all.length > 0,
    method: [
      'One database seed and one API process serve both passes, so master and #805 render the same rows.',
      'Pass 1 runs the web app with master\'s apps/web/src/lib/sanitize.ts; pass 2 restores #805\'s file and clears apps/web/.next so it compiles fresh.',
      'Pixel diffs compare master and #805 PNGs of the same size in a canvas (getImageData), counting every pixel whose RGBA differs at all.',
      'The formatted message is dated three hours before the run and every context uses UTC, so its time label cannot change between passes.',
    ],
    knownLimits: [
      'The standup is dated at seed time; a run that crosses midnight UTC between the seed and the dashboard visits would not find it (the run takes minutes).',
      'The new tab opened by the outside link is a separate page; the main video shows the click and a caption with the new tab\'s address and opener check, and its PNG is pr805-<size>-outside-link-new-tab.png.',
    ],
    pixelDiff: pixelResults,
    navigation,
    linkAttributes: { master: masterData?.linkAttributes ?? null, pr805: phaseData.linkAttributes },
    computedStyles: { master: masterData?.computedStyles ?? null, pr805: phaseData.computedStyles },
    styleAttributes: { master: masterData?.styleAttributes ?? null, pr805: phaseData.styleAttributes },
    overflow: { master: masterData?.overflow ?? null, pr805: phaseData.overflow },
    videos,
    pageErrors: [...(masterData?.pageErrors ?? []), ...pageErrors],
    http5xx: [...(masterData?.http5xx ?? []), ...http5xx],
    consoleErrors: [...(masterData?.consoleErrors ?? []), ...consoleErrors],
    standupGenerateCalls: [...(masterData?.standupGenerateCalls ?? []), ...standupGenerateCalls],
    outsideHits: [...(masterData?.outsideHits ?? []), ...outsideHits],
    checks: all,
  }, null, 2));
  console.log(`${all.length - failed} of ${all.length} checks passed (master and #805 passes).`);
}
const failedHere = checks.filter((c) => c.status === 'fail');
console.log(`${PHASE}: ${checks.length - failedHere.length} of ${checks.length} checks passed.`);
if (failedHere.length || checks.length === 0) process.exit(1);
