// Browser evidence for the source-chip fix: the Sources chips under a Defty
// answer read as words (person and a short date in the reader's locale), never
// a raw ISO time, for answers saved now and for answers saved before the fix.
// Chip links are unchanged. Runs on GitHub Actions only, against a made-up
// workspace (apps/api/test/fixtures/seed-citation-labels-evidence.ts). No AI
// model runs.
//
// One continuous video (desktop, light, en-US) plus unrecorded shots: desktop
// dark, and phone light and dark in en-GB (to show the reader's locale).
// Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_CITATION_FIXTURE_PATH;
const output = process.env.DEFT_CITATION_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 200;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};

/** What the chip should say: the person and a short date in the reader's locale (UTC in this run). */
const expectedLabel = (source, locale) => {
  const at = new Date(source.createdAt);
  const now = new Date();
  const year = (date) => new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'UTC' }).format(date);
  const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC',
    ...(year(at) === year(now) ? {} : { year: 'numeric' }) }).format(at);
  return `${source.author} · ${date}`;
};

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
/** Hold the finished step on screen, then take the picture without the caption bar. */
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`) });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});

async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(fixture.person.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

const channelUrl = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
/** The Sources block of the answer that contains `text`. */
const sourcesOf = (page, text) => page.getByText(text).first()
  .locator('xpath=ancestor::*[.//*[@aria-label="Sources"]][1]').locator('[aria-label="Sources"]').first();

/** The answer's chips say exactly the expected words, in order, and link where they always did. */
async function checkChips(page, where, text, sources, locale) {
  const block = sourcesOf(page, text);
  await block.waitFor();
  await block.scrollIntoViewIfNeeded();
  const chips = block.locator('a[title], span[title]');
  const labels = (await chips.allInnerTexts()).map((label) => label.replace(/\s+/g, ' ').trim());
  const hrefs = await chips.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href')));
  const expected = sources.map((source) => expectedLabel(source, locale));
  check(`${where}: the chips read ${JSON.stringify(expected)}`, JSON.stringify(labels) === JSON.stringify(expected), JSON.stringify(labels));
  check(`${where}: no chip shows a raw ISO time`, labels.every((label) => !ISO_TIME.test(label)), JSON.stringify(labels));
  check(`${where}: each chip links to its message, as before`, JSON.stringify(hrefs) === JSON.stringify(sources.map((source) => source.url)), JSON.stringify(hrefs));
  return block;
}

/** Nowhere on the page does a Sources block show a raw ISO time. */
async function checkNoIsoAnywhere(page, where) {
  const texts = await page.locator('[aria-label="Sources"]').allInnerTexts();
  check(`${where}: ${texts.length} Sources blocks on the page, none with a raw ISO time`, texts.length >= 2 && texts.every((value) => !ISO_TIME.test(value)), JSON.stringify(texts));
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP, theme = 'light', locale = 'en-US' } = {}, run) {
  const context = await browser.newContext({
    viewport,
    locale,
    timezoneId: 'UTC',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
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
        bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
          + 'background:rgba(15,23,42,.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(bar);
      }
      if (bar.textContent !== text) bar.textContent = text;
      bar.style.display = text && !window.__evidenceCaptionHidden ? 'block' : 'none';
    };
    setInterval(window.__paintEvidenceCaption, 500);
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
    const recording = page.video();
    await context.close();
    if (recording) await recording.saveAs(path.join(output, 'videos', `${name}.webm`)).catch(() => undefined);
  }
}

/** One still journey: open #eng and check both answers' chips. */
const still = (name, options) => journey(name, { video: false, ...options }, async (page) => {
  await signIn(page);
  await page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
  const where = `${options.viewport === PHONE ? 'Phone' : 'Desktop'} ${options.theme} ${options.locale}`;
  await checkChips(page, `${where}, older answer`, fixture.legacyAnswerText, fixture.legacySources, options.locale);
  await shot(page, `${name}-older-answer`);
  await checkChips(page, `${where}, new answer`, fixture.answerText, fixture.sources, options.locale);
  await checkNoIsoAnywhere(page, where);
  if (options.viewport === PHONE) {
    check(`${where}: the page does not scroll sideways`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  }
  await shot(page, `${name}-new-answer`);
});

let failed = null;
try {
  // The dev server compiles each page on its first visit; visit once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page);
    await page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
    await sourcesOf(page, fixture.answerText).waitFor();
    await page.waitForTimeout(2000);
  });

  await journey('source-chips', {}, async (page) => {
    const began = Date.now();
    await caption(page, `${fixture.person.name} asked Defty in #eng what CI posted this week; Defty answered with its sources`);
    await signIn(page);
    await page.goto(channelUrl, { waitUntil: 'domcontentloaded' });

    await caption(page, 'Under the answer, each source chip names the person and the day it was posted, in the reader\'s own date format');
    const block = await checkChips(page, 'Desktop light en-US, new answer', fixture.answerText, fixture.sources, 'en-US');
    await shot(page, 'desktop-light-new-answer');

    await caption(page, 'A message from an earlier year shows the year too');
    check('The earlier-year source shows its year', (await block.innerText()).includes(String(new Date(fixture.sources[3].createdAt).getUTCFullYear())));

    await caption(page, 'An older answer, saved before this fix with raw times in its sources, now reads the same way');
    await checkChips(page, 'Desktop light en-US, older answer', fixture.legacyAnswerText, fixture.legacySources, 'en-US');
    await checkNoIsoAnywhere(page, 'Desktop light en-US');
    await shot(page, 'desktop-light-older-answer');

    await caption(page, 'A chip still opens the message it names');
    const first = sourcesOf(page, fixture.answerText).locator('a[title]').first();
    await first.scrollIntoViewIfNeeded();
    await first.click();
    await page.waitForURL((url) => url.searchParams.get('message') === fixture.sources[0].id);
    check('Clicking the first chip opens its message', new URL(page.url()).searchParams.get('message') === fixture.sources[0].id, page.url());
    await shot(page, 'desktop-light-chip-opens-message');
    await caption(page, 'Sources read as words: a person and a date, never a raw timestamp');
    // Keep the closing caption on screen long enough for the video to reach its minimum length.
    await page.waitForTimeout(Math.max(1500, 33_000 - (Date.now() - began)));
  });

  await still('desktop-dark', { viewport: DESKTOP, theme: 'dark', locale: 'en-US' });
  await still('phone-light', { viewport: PHONE, theme: 'light', locale: 'en-GB' });
  await still('phone-dark', { viewport: PHONE, theme: 'dark', locale: 'en-GB' });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 893,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Source-chip evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
