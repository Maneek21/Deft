import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_KNF_FIXTURE_PATH;
const output = process.env.DEFT_KNF_EVIDENCE_DIR;
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_evidence_caption__';
const MISSING_SLUG = 'missing-page-738-demo';

if (!fixturePath || !output) {
  throw new Error('DEFT_KNF_FIXTURE_PATH and DEFT_KNF_EVIDENCE_DIR are required');
}

const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const summaryPath = path.join(output, 'summary.json');
const videosDir = path.join(output, 'videos');
await mkdir(videosDir, { recursive: true });

const checks = [];
const screenshots = [];
const videos = [];
const pageErrors = [];
let unexpectedServer5xx = 0;

async function recordCheck(id, description, fn) {
  try {
    const detail = await fn();
    checks.push({ id, description, pass: true, detail: detail ?? 'ok' });
    console.log(`PASS [${id}] ${description}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    checks.push({ id, description, pass: false, detail });
    console.error(`FAIL [${id}] ${description}: ${detail}`);
    throw err;
  }
}

async function setCaption(page, text) {
  await page.evaluate(
    ({ id, label }) => {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        Object.assign(el.style, {
          position: 'fixed',
          left: '50%',
          bottom: '16px',
          transform: 'translateX(-50%)',
          zIndex: '2147483647',
          background: 'rgba(15, 23, 42, 0.92)',
          color: '#f8fafc',
          padding: '8px 16px',
          borderRadius: '9999px',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          fontSize: '14px',
          fontWeight: '600',
          boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
          pointerEvents: 'none',
          maxWidth: '92vw',
          textAlign: 'center',
        });
        document.body.appendChild(el);
      }
      el.textContent = label;
      el.style.display = 'block';
    },
    { id: CAPTION_ID, label: text },
  );
}

async function hold(page, ms = 2000) {
  await page.waitForTimeout(ms);
}

async function shot(page, name) {
  await page.mouse.move(0, 0).catch(() => {});
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }, CAPTION_ID).catch(() => {});
  const file = `${name}.png`;
  await page.screenshot({ path: path.join(output, file), fullPage: true });
  screenshots.push(file);
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'block';
  }, CAPTION_ID).catch(() => {});
}

async function measureVideoDurationSec(videoPath) {
  const { stderr } = await execFileAsync('ffmpeg', ['-i', videoPath, '-f', 'null', '-']);
  const matches = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  assert.ok(matches.length > 0, `Could not determine duration for ${videoPath}`);
  const last = matches[matches.length - 1];
  return Number((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])).toFixed(2));
}

async function saveVideo(page, name) {
  const video = page.video();
  await page.context().close();
  assert.ok(video, `Video recording missing for ${name}`);
  const rawPath = await video.path().catch(() => null);
  const target = path.join(videosDir, name);
  await video.saveAs(target);
  if (rawPath && path.resolve(rawPath) !== path.resolve(target)) {
    await unlink(rawPath).catch(() => {});
  }
  const info = await stat(target);
  const mb = Number((info.size / (1024 * 1024)).toFixed(2));
  const durationSec = await measureVideoDurationSec(target);
  videos.push({ name: `videos/${name}`, bytes: info.size, mb, duration_sec: durationSec });
  await recordCheck(`video-bounds-${name}`, `Video ${name} is watchable (${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s) and under 10 MB`, async () => {
    assert.ok(info.size > 0 && info.size < MAX_VIDEO_BYTES, `Video ${name} must be > 0 B and < 10 MB (got ${mb} MB)`);
    assert.ok(
      durationSec >= MIN_VIDEO_SEC && durationSec <= MAX_VIDEO_SEC,
      `Video ${name} duration must be ${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s (got ${durationSec}s)`,
    );
    return `${durationSec}s, ${mb} MB`;
  });
}

async function signIn(page, email, theme = 'light', caption = null) {
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('deft-theme', t);
    document.documentElement.classList.toggle('dark', t === 'dark');
    document.documentElement.classList.toggle('light', t === 'light');
  }, theme);
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  if (caption) await setCaption(page, caption);
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert.ok(response.ok(), `Sign-in failed for ${email}: HTTP ${response.status()}`);
  await page.waitForFunction(() => Boolean(localStorage.getItem('deft-access-token')), null, { timeout: 15_000 });
  return page.evaluate(() => localStorage.getItem('deft-access-token'));
}

const browser = await chromium.launch({ headless: true, slowMo: 250 });

try {
  // 1. Desktop 1280x800 light mode (recorded video)
  const desktopCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    recordVideo: { dir: videosDir, size: { width: 1280, height: 800 } },
  });
  const page = await desktopCtx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`desktop: ${e.message}`));
  page.on('response', (res) => {
    if (res.status() >= 500 && !res.headers()['x-forced-evidence-error']) {
      unexpectedServer5xx += 1;
    }
  });

  const token = await signIn(page, fixture.claraEmail, 'light', '0. Clara signs in (1280 light)');
  assert.ok(token, 'Clara access token acquired');

  // Seed a real synthetic wiki page via POST /api/wiki so Retry recovers real DB content.
  const createRes = await fetch(`${apiBase}/api/wiki`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: 'Deployment Checklist',
      content: 'Verify database migrations and rollout health before publishing release notes.\n\nMarker: CEDAR_WIKI_RETRY_OK',
      type: 'procedure',
      scope: 'org',
      summary: 'Synthetic rollout checklist for Cedar Studio.',
      confidence: 0.95,
      tags: ['release', 'ops'],
    }),
  });
  assert.equal(createRes.status, 201, `Create wiki page failed: HTTP ${createRes.status}`);
  const createdPage = await createRes.json();
  const realSlug = createdPage.slug;
  assert.ok(realSlug, 'Created wiki page must return a slug');

  await recordCheck('desktop-light-not-found', '1280 light: missing slug renders not-found card without Edit/Delete controls or Try again', async () => {
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/wiki/${MISSING_SLUG}`),
      page.goto(`${webBase}/knowledge?slug=${encodeURIComponent(MISSING_SLUG)}`, { waitUntil: 'domcontentloaded' }),
    ]);
    assert.equal(resp.status(), 404, `Expected 404 for missing slug, got ${resp.status()}`);
    const card = page.getByRole('status').filter({ hasText: 'Page unavailable' });
    await card.waitFor({ state: 'visible', timeout: 20_000 });
    await card.getByText("This page isn't available", { exact: false }).waitFor({ state: 'visible' });
    await card.getByRole('button', { name: 'Back to Knowledge' }).waitFor({ state: 'visible' });
    assert.equal(await card.getByRole('button', { name: 'Try again' }).count(), 0, 'Not-found card must not offer Try again');
    assert.equal(await page.getByText('CEDAR_WIKI_RETRY_OK').count(), 0, 'Missing slug must not render real page content');
    await setCaption(page, '1. 1280 light: missing slug shows Page unavailable card');
    await hold(page, 6000);
    await shot(page, '01-desktop-light-not-found');

    await card.getByRole('button', { name: 'Back to Knowledge' }).click();
    await page.waitForURL((u) => u.pathname === '/knowledge' && !u.searchParams.get('slug'), { timeout: 15_000 });
    await page.getByText('Deployment Checklist').first().waitFor({ state: 'visible', timeout: 15_000 });
    await setCaption(page, '1b. Back to Knowledge returns to list');
    await hold(page, 4000);
    return `HTTP 404 -> Page unavailable card verified, Back to Knowledge returned to /knowledge`;
  });

  await recordCheck('desktop-light-error-and-retry', '1280 light: forced load error renders retryable error card and Try again recovers the page', async () => {
    let intercepted = 0;
    const targetPath = `/api/wiki/${encodeURIComponent(realSlug)}`;
    const handler = async (route) => {
      if (route.request().method() === 'GET' && new URL(route.request().url()).pathname === targetPath && intercepted === 0) {
        intercepted += 1;
        await route.fulfill({
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'x-forced-evidence-error': '1',
            'Access-Control-Allow-Origin': webBase,
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Expose-Headers': 'x-forced-evidence-error',
          },
          body: JSON.stringify({ error: 'Simulated transient load failure', code: 'INTERNAL_ERROR' }),
        });
        return;
      }
      await route.continue();
    };
    await page.route(`**${targetPath}`, handler);
    try {
      await page.goto(`${webBase}/knowledge?slug=${encodeURIComponent(realSlug)}`, { waitUntil: 'domcontentloaded' });
      const alertCard = page.getByRole('alert').filter({ hasText: "Couldn't load this page" });
      await alertCard.waitFor({ state: 'visible', timeout: 20_000 });
      await alertCard.getByText('Something went wrong while loading this page', { exact: false }).waitFor({ state: 'visible' });
      const retryBtn = alertCard.getByRole('button', { name: 'Try again' });
      await retryBtn.waitFor({ state: 'visible' });
      assert.equal(intercepted, 1, 'Expected forced 500 intercept on first load');
      await setCaption(page, '2. 1280 light: forced load error shows retryable error card');
      await hold(page, 6000);
      await shot(page, '02-desktop-light-error');

      const [retryResp] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === targetPath),
        retryBtn.click(),
      ]);
      assert.equal(retryResp.status(), 200, `Expected 200 after retry, got ${retryResp.status()}`);
      await page.getByText('CEDAR_WIKI_RETRY_OK', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await page.getByRole('alert').filter({ hasText: "Couldn't load this page" }).count(), 0);
      await setCaption(page, '3. 1280 light: Try again recovered Deployment Checklist');
      await hold(page, 7000);
      await shot(page, '03-desktop-light-retry-recovered');
      return `forced 500 -> error card -> retry HTTP 200 -> Deployment Checklist rendered`;
    } finally {
      await page.unroute(`**${targetPath}`, handler);
    }
  });

  const storageState = await desktopCtx.storageState();
  await saveVideo(page, '01-knowledge-not-found-desktop.webm');

  // 2. Phone 390x844 dark mode
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
    storageState,
  });
  await phoneCtx.addInitScript(() => {
    localStorage.setItem('deft-theme', 'dark');
  });
  const phonePage = await phoneCtx.newPage();
  phonePage.on('pageerror', (e) => pageErrors.push(`phone-dark: ${e.message}`));
  phonePage.on('response', (res) => {
    if (res.status() >= 500 && !res.headers()['x-forced-evidence-error']) {
      unexpectedServer5xx += 1;
    }
  });

  await recordCheck('phone-dark-not-found', '390 dark: missing slug renders not-found card with zero horizontal overflow', async () => {
    const [resp] = await Promise.all([
      phonePage.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/wiki/${MISSING_SLUG}`),
      phonePage.goto(`${webBase}/knowledge?slug=${encodeURIComponent(MISSING_SLUG)}`, { waitUntil: 'domcontentloaded' }),
    ]);
    assert.equal(resp.status(), 404);
    const card = phonePage.getByRole('status').filter({ hasText: 'Page unavailable' });
    await card.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await card.getByRole('button', { name: 'Try again' }).count(), 0);
    const isDark = await phonePage.evaluate(() => document.documentElement.classList.contains('dark'));
    assert.equal(isDark, true, 'Expected dark theme class on documentElement');
    const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `Phone dark not-found horizontal overflow: ${overflow}px`);
    await hold(phonePage, 1000);
    await shot(phonePage, '04-phone-dark-not-found');
    return `HTTP 404 -> Page unavailable card in dark mode, overflow=${overflow}px`;
  });

  await recordCheck('phone-dark-error-and-retry', '390 dark: forced load error renders retryable error card and Try again recovers the page with zero horizontal overflow', async () => {
    let intercepted = 0;
    const targetPath = `/api/wiki/${encodeURIComponent(realSlug)}`;
    const handler = async (route) => {
      if (route.request().method() === 'GET' && new URL(route.request().url()).pathname === targetPath && intercepted === 0) {
        intercepted += 1;
        await route.fulfill({
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'x-forced-evidence-error': '1',
            'Access-Control-Allow-Origin': webBase,
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Expose-Headers': 'x-forced-evidence-error',
          },
          body: JSON.stringify({ error: 'Simulated transient load failure', code: 'INTERNAL_ERROR' }),
        });
        return;
      }
      await route.continue();
    };
    await phonePage.route(`**${targetPath}`, handler);
    try {
      await phonePage.goto(`${webBase}/knowledge?slug=${encodeURIComponent(realSlug)}`, { waitUntil: 'domcontentloaded' });
      const alertCard = phonePage.getByRole('alert').filter({ hasText: "Couldn't load this page" });
      await alertCard.waitFor({ state: 'visible', timeout: 20_000 });
      const retryBtn = alertCard.getByRole('button', { name: 'Try again' });
      await retryBtn.waitFor({ state: 'visible' });
      const errOverflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(errOverflow <= 1, `Phone dark error card overflow: ${errOverflow}px`);
      await hold(phonePage, 1000);
      await shot(phonePage, '05-phone-dark-error');

      const [retryResp] = await Promise.all([
        phonePage.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === targetPath),
        retryBtn.click(),
      ]);
      assert.equal(retryResp.status(), 200);
      await phonePage.getByText('CEDAR_WIKI_RETRY_OK', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
      const okOverflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(okOverflow <= 1, `Phone dark recovered overflow: ${okOverflow}px`);
      await hold(phonePage, 1000);
      await shot(phonePage, '06-phone-dark-retry-recovered');
      return `forced 500 -> error card (overflow=${errOverflow}px) -> retry HTTP 200 (overflow=${okOverflow}px)`;
    } finally {
      await phonePage.unroute(`**${targetPath}`, handler);
    }
  });

  await phoneCtx.close();

  await recordCheck('zero-page-errors-and-5xx', 'Zero uncaught page errors and zero unexpected server 5xx responses', async () => {
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
    assert.equal(unexpectedServer5xx, 0, `Unexpected server 5xx count: ${unexpectedServer5xx}`);
    return '0 page errors, 0 unexpected 5xx';
  });
} finally {
  await browser.close();
  const failed = checks.filter((c) => !c.pass).length;
  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        feature: 'knowledge-not-found-state',
        pr: 738,
        all_passed: failed === 0 && pageErrors.length === 0 && unexpectedServer5xx === 0,
        passed_count: checks.filter((c) => c.pass).length,
        failed_count: failed,
        unexpected_server_5xx: unexpectedServer5xx,
        checks,
        screenshots,
        videos,
        errors: pageErrors,
      },
      null,
      2,
    ),
  );
}
