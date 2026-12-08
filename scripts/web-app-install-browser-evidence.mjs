import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_WEB_APP_INSTALL_FIXTURE_PATH;
const output = process.env.DEFT_WEB_APP_INSTALL_EVIDENCE_DIR;
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const switchOffMode = process.argv.includes('--switch-off');

const IPHONE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_evidence_caption__';

if (!fixturePath || !output) {
  throw new Error('DEFT_WEB_APP_INSTALL_FIXTURE_PATH and DEFT_WEB_APP_INSTALL_EVIDENCE_DIR are required');
}

const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const summaryPath = path.join(output, 'summary.json');
const videosDir = path.join(output, 'videos');
await mkdir(videosDir, { recursive: true });

let existingSummary = { feature: 'web-app-install', checks: [], screenshots: [], videos: [], errors: [] };
if (switchOffMode) {
  try {
    existingSummary = JSON.parse(await readFile(summaryPath, 'utf8'));
  } catch {
    // Start fresh if summary.json is absent.
  }
}

const checks = existingSummary.checks;
const screenshots = existingSummary.screenshots;
const videos = existingSummary.videos;
const pageErrors = existingSummary.errors;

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
          top: '12px',
          transform: 'translateX(-50%)',
          zIndex: '2147483647',
          background: 'rgba(15, 23, 42, 0.92)',
          color: '#f8fafc',
          padding: '6px 14px',
          borderRadius: '9999px',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          fontSize: '13px',
          fontWeight: '600',
          letterSpacing: '0.01em',
          boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
          pointerEvents: 'none',
          maxWidth: '92vw',
          textAlign: 'center',
          lineHeight: '1.35',
          whiteSpace: 'normal',
        });
        document.body.appendChild(el);
      }
      el.textContent = label;
      el.style.display = 'block';
    },
    { id: CAPTION_ID, label: text },
  );
}

async function hold(page, ms = 1500) {
  await page.waitForTimeout(ms);
}

/** Takes a clean full-page screenshot with caption hidden and mouse parked. */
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

/** Takes a close-up screenshot of a locator with caption hidden and mouse parked. */
async function shotCloseup(page, locator, name) {
  await page.mouse.move(0, 0).catch(() => {});
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }, CAPTION_ID).catch(() => {});
  const file = `${name}.png`;
  await locator.screenshot({ path: path.join(output, file) });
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

async function signIn(page, theme = 'dark', caption = null) {
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('deft-theme', t);
    document.documentElement.classList.toggle('dark', t === 'dark');
    document.documentElement.classList.toggle('light', t === 'light');
  }, theme);
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  if (caption) await setCaption(page, caption);
  await page.locator('#login-email').fill(fixture.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert.ok(response.ok(), `Sign-in failed: HTTP ${response.status()}`);
  await page.waitForFunction(() => Boolean(localStorage.getItem('deft-access-token')), null, { timeout: 15_000 });
}

function pngDimensions(buf) {
  assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG', 'Icon response must be a valid PNG');
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
}

const browser = await chromium.launch({ headless: true, slowMo: 300 });

try {
  if (switchOffMode) {
    // Switch OFF: manifest is empty {}, Apple meta tags absent, iPhone Safari hint never renders.
    await recordCheck('switch-off-manifest-empty', 'Switch OFF serves empty /manifest.webmanifest ({})', async () => {
      const res = await fetch(`${webBase}/manifest.webmanifest`);
      assert.equal(res.status, 200);
      const manifest = await res.json();
      assert.deepEqual(manifest, {}, `Expected empty manifest when switch OFF, got ${JSON.stringify(manifest)}`);
      return 'manifest={}';
    });

    const offCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_SAFARI_UA,
      colorScheme: 'dark',
    });
    const offPage = await offCtx.newPage();
    offPage.on('pageerror', (e) => pageErrors.push(`switch-off: ${e.message}`));
    await signIn(offPage, 'dark');

    await recordCheck('switch-off-phone-no-hint', 'Switch OFF omits Apple home-screen meta tags and never shows iOS install hint on phone 390x844', async () => {
      await offPage.goto(`${webBase}/dashboard`, { waitUntil: 'domcontentloaded' });
      await offPage.locator('main, [role="main"], nav').first().waitFor({ state: 'visible', timeout: 20_000 });
      await hold(offPage, 1800);
      assert.equal(await offPage.getByText('Add Deft to your Home Screen').count(), 0, 'Install hint must NOT render when switch is OFF');
      const appleMetaCount = await offPage.evaluate(
        () => document.querySelectorAll('meta[name="apple-mobile-web-app-capable"], link[rel="apple-touch-icon"]').length,
      );
      assert.equal(appleMetaCount, 0, 'Apple home-screen tags must be absent when switch is OFF');
      await shot(offPage, '05-phone-switch-off-no-hint');
      return 'no install hint, 0 Apple home-screen meta tags';
    });

    await offCtx.close();
  } else {
    // Switch ON: verify manifest JSON, all 3 PNG icon files at declared dimensions, and /deft-sw.js.
    await recordCheck('switch-on-manifest-and-icons', '/manifest.webmanifest returns expected Deft metadata and every icon loads at its declared PNG size', async () => {
      const res = await fetch(`${webBase}/manifest.webmanifest`);
      assert.equal(res.status, 200, `Expected 200 from /manifest.webmanifest, got ${res.status}`);
      const manifest = await res.json();
      assert.equal(manifest.name, 'Deft');
      assert.equal(manifest.short_name, 'Deft');
      assert.equal(manifest.start_url, '/');
      assert.equal(manifest.scope, '/');
      assert.equal(manifest.display, 'standalone');
      assert.equal(manifest.theme_color, '#131315');
      assert.equal(manifest.background_color, '#131315');
      assert.ok(Array.isArray(manifest.icons) && manifest.icons.length === 3, `Expected 3 icons, got ${manifest.icons?.length}`);

      const verifiedIcons = [];
      for (const icon of manifest.icons) {
        const iconRes = await fetch(`${webBase}${icon.src}`);
        assert.equal(iconRes.status, 200, `Icon ${icon.src} failed: HTTP ${iconRes.status}`);
        assert.match(iconRes.headers.get('content-type') ?? '', /image\/png/i);
        const buf = Buffer.from(await iconRes.arrayBuffer());
        const actualSize = pngDimensions(buf);
        assert.equal(actualSize, icon.sizes, `Icon ${icon.src} declared ${icon.sizes} but PNG is ${actualSize}`);
        verifiedIcons.push(`${icon.src} (${actualSize}, ${icon.purpose}, ${buf.length} B)`);
      }
      return `name=${manifest.name}, display=${manifest.display}, icons=[${verifiedIcons.join('; ')}]`;
    });

    // Continuous watchable phone 390x844 journey (iPhone Safari UA, switch ON)
    const phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_SAFARI_UA,
      colorScheme: 'dark',
      recordVideo: { dir: videosDir, size: { width: 390, height: 844 } },
    });
    const page = await phoneCtx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`phone-on: ${e.message}`));
    await signIn(page, 'dark', '1. Hannah signs in (iPhone Safari)');

    await recordCheck('switch-on-phone-meta-and-sw', 'Apple web-app meta tags are present and /deft-sw.js registers at / scope without clash', async () => {
      await page.goto(`${webBase}/dashboard`, { waitUntil: 'domcontentloaded' });
      const hint = page.getByRole('status').filter({ hasText: 'Add Deft to your Home Screen' });
      await hint.waitFor({ state: 'visible', timeout: 25_000 });
      await setCaption(page, '2. Phone: iOS install hint visible (dark)');

      const headCheck = await page.evaluate(() => ({
        manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href'),
        appleCapable: document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.getAttribute('content'),
        appleTitle: document.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content'),
        appleIcon: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'),
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
      }));
      assert.equal(headCheck.manifestHref, '/manifest.webmanifest');
      assert.equal(headCheck.appleCapable, 'yes');
      assert.equal(headCheck.appleTitle, 'Deft');
      assert.equal(headCheck.appleIcon, '/brand/deft-192.png');
      assert.equal(headCheck.themeColor, '#131315');

      const swScope = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.register('/deft-sw.js');
        return reg.scope;
      });
      assert.equal(new URL(swScope).pathname, '/', `Expected /deft-sw.js scope '/', got ${swScope}`);
      await hold(page, 4000);
      return `meta verified, sw scope=${swScope}`;
    });

    await recordCheck('switch-on-phone-hint-dark-and-light', 'Phone 390x844 displays iOS install hint cleanly in dark and light themes with no overflow', async () => {
      const hint = page.getByRole('status').filter({ hasText: 'Add Deft to your Home Screen' });
      await hint.getByText('Tap Share in Safari.').waitFor({ state: 'visible' });
      await hint.getByText('Choose Add to Home Screen.').waitFor({ state: 'visible' });
      await hint.getByText('Notifications on iPhone work only from the Home Screen app.').waitFor({ state: 'visible' });
      const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(darkOverflow <= 1, `Phone dark overflow: ${darkOverflow}px`);
      await hold(page, 3500);
      await shot(page, '01-phone-install-hint-dark');
      await shotCloseup(page, hint, '01b-install-hint-closeup-dark');

      await setCaption(page, '3. Phone: iOS install hint (light)');
      await page.evaluate(() => {
        localStorage.setItem('deft-theme', 'light');
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await hint.waitFor({ state: 'visible', timeout: 20_000 });
      const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(lightOverflow <= 1, `Phone light overflow: ${lightOverflow}px`);
      await hold(page, 4000);
      await shot(page, '02-phone-install-hint-light');
      await shotCloseup(page, hint, '02b-install-hint-closeup-light');
      return `dark overflow=${darkOverflow}px, light overflow=${lightOverflow}px`;
    });

    await recordCheck('switch-on-phone-hint-dismissible', 'Tapping Dismiss hides the iOS install hint and persists across reloads and navigation', async () => {
      const hint = page.getByRole('status').filter({ hasText: 'Add Deft to your Home Screen' });
      await setCaption(page, '4. Phone: tap Dismiss on install hint');
      await hold(page, 2500);
      await hint.getByRole('button', { name: 'Dismiss' }).tap();
      await hint.waitFor({ state: 'hidden', timeout: 10_000 });
      const dismissedFlag = await page.evaluate(() => localStorage.getItem('deft-ios-install-hint-dismissed'));
      assert.equal(dismissedFlag, '1', 'Dismissal must persist in localStorage');
      await hold(page, 3500);

      await setCaption(page, '5. Phone: reload keeps hint dismissed');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('main, [role="main"], nav').first().waitFor({ state: 'visible', timeout: 20_000 });
      await hold(page, 4000);
      assert.equal(await page.getByText('Add Deft to your Home Screen').count(), 0, 'Hint must stay hidden after reload');
      await shot(page, '03-phone-install-hint-dismissed');

      await setCaption(page, '6. Phone: open Inbox — stays hidden');
      const inboxRes = await page.goto(`${webBase}/inbox`, { waitUntil: 'domcontentloaded' });
      assert.ok(inboxRes && inboxRes.status() < 400, `Expected /inbox HTTP < 400, got ${inboxRes?.status()}`);
      await page.getByRole('heading', { name: 'Inbox' }).waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('tablist', { name: 'Inbox lanes' }).waitFor({ state: 'visible', timeout: 20_000 });
      await hold(page, 4500);
      assert.equal(await page.getByText('Add Deft to your Home Screen').count(), 0, 'Hint must stay hidden after navigation');
      return 'dismissed flag persisted across reload and /inbox navigation (HTTP < 400)';
    });

    const storageState = await phoneCtx.storageState();
    await saveVideo(page, '01-web-app-install-phone-on.webm');

    // Non-iPhone Safari phone (Android Chrome): manifest is enabled, iPhone-only hint stays hidden.
    const androidCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: ANDROID_CHROME_UA,
      colorScheme: 'dark',
      storageState,
    });
    await androidCtx.addInitScript(() => {
      localStorage.removeItem('deft-ios-install-hint-dismissed');
      localStorage.setItem('deft-theme', 'dark');
    });
    const androidPage = await androidCtx.newPage();
    androidPage.on('pageerror', (e) => pageErrors.push(`android: ${e.message}`));
    await recordCheck('switch-on-android-no-ios-hint', 'Android Chrome on phone 390x844 has manifest link but does NOT show the iPhone Safari hint', async () => {
      await androidPage.goto(`${webBase}/dashboard`, { waitUntil: 'domcontentloaded' });
      await androidPage.locator('main, [role="main"], nav').first().waitFor({ state: 'visible', timeout: 20_000 });
      await hold(androidPage, 1500);
      assert.equal(await androidPage.getByText('Add Deft to your Home Screen').count(), 0, 'iPhone hint must not show on Android Chrome');
      const manifestHref = await androidPage.evaluate(() => document.querySelector('link[rel="manifest"]')?.getAttribute('href'));
      assert.equal(manifestHref, '/manifest.webmanifest');
      await shot(androidPage, '04-phone-android-no-ios-hint');
      return 'Android Chrome sees manifest without iPhone-specific hint';
    });
    await androidCtx.close();
  }

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
} finally {
  await browser.close();
  const failed = checks.filter((c) => !c.pass).length;
  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        feature: 'web-app-install',
        all_passed: failed === 0 && pageErrors.length === 0,
        passed_count: checks.filter((c) => c.pass).length,
        failed_count: failed,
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
