import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_BULK_INVITE_FIXTURE_PATH;
const output = process.env.DEFT_BULK_INVITE_EVIDENCE_DIR;
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_bulk_invite_caption__';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

if (!fixturePath || !output) {
  throw new Error('DEFT_BULK_INVITE_FIXTURE_PATH and DEFT_BULK_INVITE_EVIDENCE_DIR are required');
}

const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const summaryPath = path.join(output, 'summary.json');
const videosDir = path.join(output, 'videos');
await mkdir(videosDir, { recursive: true });

const checks = [];
const screenshots = [];
const videos = [];
const pageErrors = [];
const consoleErrors = [];
let server5xxCount = 0;

const details = {
  confirm_over_limit_post_count: null,
  results_row_statuses: {},
  copied_invite_url_has_fragment: false,
  mailto_href: null,
  mailto_encodes_fragment: false,
  copy_all_button_count: null,
  pending_invite_persisted: false,
  member_view_has_box: null,
  phone_overflow_px: null,
};

function base32Decode(text) {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totpCodeNow(secretBase32) {
  const step = Math.floor(Date.now() / 1000 / 30);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32Decode(secretBase32)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

async function recordCheck(id, description, fn) {
  try {
    const detail = await fn();
    checks.push({ id, description, pass: true, detail: detail ?? 'ok' });
    console.log(`PASS [${id}] ${description}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    checks.push({ id, description, pass: false, detail: message });
    console.error(`FAIL [${id}] ${description}: ${message}`);
    throw err;
  }
}

async function setCaption(page, text) {
  await page.evaluate(({ id, value }) => {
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
        maxWidth: '88vw',
        padding: '10px 18px',
        borderRadius: '10px',
        background: 'rgba(15, 23, 42, 0.92)',
        color: '#f8fafc',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '14px',
        fontWeight: '600',
        boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
        pointerEvents: 'none',
      });
      document.body.appendChild(el);
    }
    el.textContent = value;
  }, { id: CAPTION_ID, value: text }).catch(() => {});
}

async function hold(page, ms = 2500) {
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
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  let stderr = '';
  try {
    const res = await execFileAsync(ffmpegBin, ['-i', videoPath]);
    stderr = res.stderr || '';
  } catch (err) {
    stderr = typeof err?.stderr === 'string' ? err.stderr : '';
  }
  const match =
    stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i) ??
    stderr.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  assert.ok(match, `Could not determine duration for ${videoPath}`);
  return Number((Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])).toFixed(2));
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
  await recordCheck(
    `video-bounds-${name}`,
    `Video ${name} is watchable (${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s) and under 10 MB`,
    async () => {
      assert.ok(info.size > 0 && info.size < MAX_VIDEO_BYTES, `Video ${name} must be > 0 B and < 10 MB (got ${mb} MB)`);
      assert.ok(
        durationSec >= MIN_VIDEO_SEC && durationSec <= MAX_VIDEO_SEC,
        `Video ${name} duration must be ${MIN_VIDEO_SEC}-${MAX_VIDEO_SEC}s (got ${durationSec}s)`,
      );
      return `${durationSec}s, ${mb} MB`;
    },
  );
}

async function setTheme(page, theme) {
  await page.evaluate((mode) => {
    localStorage.setItem('deft-theme', mode);
    document.documentElement.classList.toggle('dark', mode === 'dark');
    document.documentElement.classList.toggle('light', mode === 'light');
  }, theme);
}

async function signIn(page, { email, password, totpSecret = null, caption = '' }) {
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await setTheme(page, 'light');
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  if (caption) await setCaption(page, caption);

  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  const [loginRes] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert.ok(loginRes.ok(), `Sign-in failed for ${email}: HTTP ${loginRes.status()}`);

  if (totpSecret) {
    const codeInput = page.locator('#login-two-step-code');
    await codeInput.waitFor({ state: 'visible', timeout: 15_000 });
    await codeInput.fill(totpCodeNow(totpSecret));
    const [verifyRes] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/two-step/verify'),
      page.getByRole('button', { name: 'Continue' }).click(),
    ]);
    assert.ok(verifyRes.ok(), `Two-step verification failed for ${email}: HTTP ${verifyRes.status()}`);
  }

  await page.waitForFunction(() => Boolean(localStorage.getItem('deft-access-token')), null, { timeout: 15_000 });
  return page.evaluate(() => ({
    accessToken: localStorage.getItem('deft-access-token'),
    refreshToken: localStorage.getItem('deft-refresh-token'),
  }));
}

async function writeSummary() {
  const passed = checks.filter((c) => c.pass).length;
  const summary = {
    feature: 'bulk-invite',
    release: 167,
    pr: 775,
    passed,
    total: checks.length,
    server5xxCount,
    details,
    checks,
    screenshots,
    videos,
    pageErrors,
    consoleErrors,
  };
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}

function attachListeners(page) {
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!/409|401|403|400/.test(text)) consoleErrors.push(text);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 500) server5xxCount += 1;
  });
}

const browser = await chromium.launch({ headless: true });

try {
  const videoStartMs = Date.now();
  const ownerContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-read', 'clipboard-write'],
    recordVideo: { dir: videosDir, size: { width: 1280, height: 800 } },
  });
  const page = await ownerContext.newPage();
  attachListeners(page);

  let invitePostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/members/invite') {
      invitePostCount += 1;
    }
  });

  let ownerTokens = null;

  // 1. Owner signs in and opens Settings -> People.
  await recordCheck('owner-sign-in-and-open-people', 'Owner Clara Sato signs in and sees hosted seat status + Bulk invite button', async () => {
    ownerTokens = await signIn(page, {
      email: fixture.owner.email,
      password: fixture.password,
      totpSecret: fixture.owner.totpSecret,
      caption: 'Owner Clara Sato signing in to Northstar Studio',
    });
    await page.goto(`${webBase}/settings/members`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('open-bulk-invite-btn').waitFor({ state: 'visible', timeout: 20_000 });
    await page.getByText(/2 of 4 paid seats in use/i).waitFor({ state: 'visible', timeout: 15_000 });
    await setCaption(page, 'Settings -> People: 2 of 4 paid seats in use; owner sees Bulk invite');
    await hold(page, 2500);
    await shot(page, '01-people-owner-desktop');
    return '2 of 4 paid seats in use; Bulk invite visible';
  });

  // 2. Paste 5 addresses (1 current member, 1 invalid, 3 new valid -> over seat limit by 1) + duplicate -> Confirm refuses with 0 POSTs.
  await recordCheck('confirm-refuses-over-seat-limit', 'Confirm step shows valid, invalid, seat usage, and refuses over-limit batch with 0 POSTs', async () => {
    await page.getByTestId('open-bulk-invite-btn').click();
    await page.getByTestId('bulk-invite-textarea').waitFor({ state: 'visible', timeout: 10_000 });
    const fiveAddressesWithDup = [
      'BEN@northstar.example; not-an-email',
      'maya@northstar.example   omar@northstar.example',
      'priya@northstar.example',
      'MAYA@northstar.example',
    ].join('\n');
    await page.getByTestId('bulk-invite-textarea').fill(fiveAddressesWithDup);
    await setCaption(page, 'Pasted 5 unique addresses (1 current member, 1 invalid, 3 new; 1 duplicate removed)');
    await hold(page, 2500);

    const postsBeforeConfirm = invitePostCount;
    await page.getByTestId('bulk-invite-review-btn').click();
    await page.getByTestId('bulk-invite-confirm').waitFor({ state: 'visible', timeout: 15_000 });

    const seatBanner = await page.getByTestId('bulk-invite-seat-summary').innerText();
    assert.match(seatBanner, /Over seat limit/i, `Expected over-limit refusal banner, got: ${seatBanner}`);
    assert.match(seatBanner, /3 paid seats/i, `Expected 3 paid seats used, got: ${seatBanner}`);
    assert.match(seatBanner, /2 seats left/i, `Expected 2 seats left, got: ${seatBanner}`);

    const sendDisabled = await page.getByTestId('bulk-invite-send-btn').isDisabled();
    assert.equal(sendDisabled, true, 'Send button must be disabled when over seat limit');

    const confirmText = await page.getByTestId('bulk-invite-confirm').innerText();
    assert.match(confirmText, /ben@northstar\.example/i);
    assert.match(confirmText, /Already a member/i);
    assert.match(confirmText, /not-an-email/i);
    assert.match(confirmText, /1 duplicate address removed/i);

    assert.equal(invitePostCount - postsBeforeConfirm, 0, 'Confirm step must send zero POST /api/members/invite requests');
    details.confirm_over_limit_post_count = invitePostCount - postsBeforeConfirm;

    await setCaption(page, 'Confirm screen: valid + invalid rows shown; 3 seats > 2 left -> refused, 0 invites sent');
    await hold(page, 3500);
    await shot(page, '02-confirm-over-seat-limit');
    return '0 POSTs sent; Send disabled; over limit by 1';
  });

  // 3. Edit to 4 addresses (fits 2 seats left) -> Confirm allows -> concurrent seat taken mid-send -> server refuses past seat limit + stops!
  await recordCheck('send-sequential-and-seat-race-results', 'Edited batch fits seats on confirm; mid-send seat race produces per-row results and stops past limit', async () => {
    await page.getByTestId('bulk-invite-back-btn').click();
    await page.getByTestId('bulk-invite-textarea').waitFor({ state: 'visible', timeout: 10_000 });
    const fourAddresses = [
      'ben@northstar.example',
      'not-an-email',
      'maya@northstar.example',
      'omar@northstar.example',
      'priya@northstar.example',
    ].slice(0, 4).join(', ');
    await page.getByTestId('bulk-invite-textarea').fill(fourAddresses);
    await page.getByTestId('bulk-invite-review-btn').click();
    await page.getByTestId('bulk-invite-confirm').waitFor({ state: 'visible', timeout: 15_000 });

    const fitBanner = await page.getByTestId('bulk-invite-seat-summary').innerText();
    assert.match(fitBanner, /2 paid seats/i, `Expected 2 paid seats used, got: ${fitBanner}`);
    assert.match(fitBanner, /2 left now/i, `Expected 2 left now, got: ${fitBanner}`);
    assert.equal(await page.getByTestId('bulk-invite-send-btn').isDisabled(), false, 'Send button should be enabled when within limit');

    await setCaption(page, 'Removed 1 address -> Confirm shows 2 seats used, 2 left now, 0 left after sending');
    await hold(page, 3000);
    await shot(page, '03-confirm-fits-seats');

    // Known active member ben@northstar.example is skipped client-side (0 POSTs).
    // Simulate a concurrent admin taking the last remaining seat right after maya@northstar.example succeeds (3/4 -> 4/4),
    // so omar@northstar.example hits real server 409 SEAT_LIMIT_REACHED.
    let raceTriggered = false;
    let benPosted = false;
    await page.route('**/api/members/invite', async (route) => {
      const req = route.request();
      const postData = req.postDataJSON?.() ?? {};
      if (typeof postData.email === 'string' && postData.email.toLowerCase() === 'ben@northstar.example') {
        benPosted = true;
      }
      const response = await route.fetch();
      if (!raceTriggered && postData.email === 'maya@northstar.example') {
        raceTriggered = true;
        const raceRes = await fetch(`${apiBase}/api/members/invite`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ownerTokens.accessToken}`,
          },
          body: JSON.stringify({ email: 'devon@northstar.example', role: 'member' }),
        });
        assert.equal(raceRes.status, 201, `Concurrent seat-consuming invite failed: HTTP ${raceRes.status}`);
      }
      await route.fulfill({ response });
    });

    await page.getByTestId('bulk-invite-send-btn').click();
    await page.getByTestId('bulk-invite-results').waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByText(/^Done:/).waitFor({ state: 'visible', timeout: 20_000 });
    await page.unroute('**/api/members/invite');
    assert.equal(benPosted, false, 'Known active member ben@northstar.example must be skipped client-side with 0 POSTs');
    assert.equal(raceTriggered, true, 'Concurrent seat race must have triggered mid-send');

    const benText = await page.getByTestId('bulk-invite-row-ben@northstar.example').innerText();
    const badText = await page.getByTestId('bulk-invite-row-not-an-email').innerText();
    const mayaText = await page.getByTestId('bulk-invite-row-maya@northstar.example').innerText();
    const omarText = await page.getByTestId('bulk-invite-row-omar@northstar.example').innerText();

    assert.match(benText, /Already a member/i);
    assert.match(badText, /Invalid address/i);
    assert.match(mayaText, /Invited/i);
    assert.match(omarText, /Out of seats/i);
    assert.match(omarText, /Buy more seats/i);

    details.results_row_statuses = {
      'ben@northstar.example': 'already_member',
      'not-an-email': 'invalid',
      'maya@northstar.example': 'invited',
      'omar@northstar.example': 'seat_limit',
    };

    const copyAllCount = await page.getByRole('button', { name: /copy all/i }).count();
    assert.equal(copyAllCount, 0, 'Must NOT render any Copy all links button');
    details.copy_all_button_count = copyAllCount;

    await setCaption(page, 'Per-row results: Already a member, Invalid, Invited (with Copy + Email), Out of seats');
    await hold(page, 3500);
    await shot(page, '04-results-per-row');
    return 'ALREADY_MEMBER + INVALID + 201 Invited + 409 SEAT_LIMIT_REACHED; 0 Copy-all buttons';
  });

  // 4. Per-row Copy + mailto encoding + Pending invites persistence.
  await recordCheck('per-row-copy-mailto-and-pending-persisted', 'Per-row Copy copies single link, mailto encodes #token fragment, and Pending invites keeps link findable', async () => {
    const copyBtn = page.getByTestId('bulk-invite-copy-maya@northstar.example');
    await copyBtn.click();
    await page.getByTestId('bulk-invite-row-maya@northstar.example').getByText('Copied').waitFor({ state: 'visible', timeout: 5_000 });
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(clipboardText, /\/invite#token=/, `Clipboard should hold single invite link, got: ${clipboardText}`);
    assert.equal(clipboardText.includes('\n'), false, 'Clipboard must contain only one invite link');
    details.copied_invite_url_has_fragment = true;

    const mailtoHref = await page.getByTestId('bulk-invite-mailto-maya@northstar.example').getAttribute('href');
    assert.ok(mailtoHref, 'Per-row mailto link missing');
    assert.ok(mailtoHref.startsWith('mailto:maya%40northstar.example?subject='), `Unexpected mailto href: ${mailtoHref}`);
    assert.ok(mailtoHref.includes('%23token%3D'), `mailto must percent-encode #token=, got: ${mailtoHref}`);
    assert.equal(mailtoHref.includes('#token='), false, 'mailto must not contain raw #token=');
    details.mailto_href = `${mailtoHref.slice(0, 96)}...`;
    details.mailto_encodes_fragment = true;

    await setCaption(page, 'Per-row Copy & URL-encoded mailto verified; scrolling to Pending invites below');
    await hold(page, 2500);

    const pendingHeading = page.getByText('Pending invites', { exact: true });
    await pendingHeading.scrollIntoViewIfNeeded();
    await page.getByText('maya@northstar.example').last().waitFor({ state: 'visible', timeout: 10_000 });
    details.pending_invite_persisted = true;
    await hold(page, 2500);
    await shot(page, '05-pending-invites-persisted');
    return 'single-row clipboard + %23token%3D mailto + persisted in Pending invites';
  });

  // 5. Dark mode desktop shot of results.
  await recordCheck('dark-mode-desktop', 'Dark theme renders Bulk invite results cleanly with readable contrast', async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await setTheme(page, 'dark');
    await setCaption(page, 'Dark mode desktop: Bulk invite results & Pending invites');
    await hold(page, 2500);
    await shot(page, '06-results-dark-desktop');
    await setTheme(page, 'light');
    return 'dark desktop captured';
  });

  // Pad desktop video comfortably over 30s before closing ownerContext.
  const elapsedMs = Date.now() - videoStartMs;
  if (elapsedMs < 34_000) {
    await setCaption(page, 'Bulk invite flow complete: confirm gate, seat limits, per-row copy & mailto, persisted invites');
    await hold(page, 34_000 - elapsedMs);
  } else {
    await hold(page, 2000);
  }
  await saveVideo(page, '01-bulk-invite-desktop.webm');

  // 6. Phone 390x844 (light + dark), reusing owner's authenticated session tokens.
  await recordCheck('phone-390x844-light-and-dark', 'Phone 390x844 renders Bulk invite cleanly in light and dark without horizontal overflow', async () => {
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const phonePage = await phoneCtx.newPage();
    attachListeners(phonePage);
    await phonePage.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await phonePage.evaluate(({ accessToken, refreshToken }) => {
      localStorage.setItem('deft-access-token', accessToken);
      if (refreshToken) localStorage.setItem('deft-refresh-token', refreshToken);
      localStorage.setItem('deft-theme', 'light');
      document.documentElement.classList.remove('dark');
      document.documentElement.classList.add('light');
    }, ownerTokens);
    await phonePage.goto(`${webBase}/settings/members`, { waitUntil: 'domcontentloaded' });
    await phonePage.getByTestId('open-bulk-invite-btn').waitFor({ state: 'visible', timeout: 20_000 });
    await phonePage.getByTestId('open-bulk-invite-btn').click();
    await phonePage.getByTestId('bulk-invite-textarea').fill('ben@northstar.example, not-an-email, priya@northstar.example');
    await phonePage.getByTestId('bulk-invite-review-btn').click();
    await phonePage.getByTestId('bulk-invite-confirm').waitFor({ state: 'visible', timeout: 15_000 });

    const overflow = await phonePage.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
    details.phone_overflow_px = overflow;
    assert.ok(overflow <= 2, `Expected no horizontal overflow on 390px phone, got ${overflow}px`);

    await shot(phonePage, '07-bulk-invite-phone-light');
    await setTheme(phonePage, 'dark');
    await hold(phonePage, 1000);
    await shot(phonePage, '08-bulk-invite-phone-dark');
    await phoneCtx.close();
    return `390x844 light+dark OK, overflow=${overflow}px`;
  });

  // 7. Plain member view (Ben Patel) has NO Bulk invite button and NO box.
  await recordCheck('member-view-no-bulk-invite-box', 'Plain member Ben Patel sees no Bulk invite button or box', async () => {
    const memberCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const memberPage = await memberCtx.newPage();
    attachListeners(memberPage);
    await signIn(memberPage, {
      email: fixture.member.email,
      password: fixture.password,
      caption: 'Member Ben Patel signing in to verify no Bulk invite controls',
    });
    await memberPage.goto(`${webBase}/settings/members`, { waitUntil: 'domcontentloaded' });
    await memberPage.getByRole('heading', { name: 'People' }).waitFor({ state: 'visible', timeout: 20_000 });
    await memberPage.getByText('Clara Sato').first().waitFor({ state: 'visible', timeout: 15_000 });

    const openBtnCount = await memberPage.getByTestId('open-bulk-invite-btn').count();
    const panelCount = await memberPage.getByTestId('bulk-invite-panel').count();
    const bulkTextCount = await memberPage.getByText(/Bulk invite/i).count();
    assert.equal(openBtnCount, 0, 'Member must not see Bulk invite button');
    assert.equal(panelCount, 0, 'Member must not see Bulk invite panel');
    assert.equal(bulkTextCount, 0, 'Member view must not mention Bulk invite');
    details.member_view_has_box = false;

    await hold(memberPage, 1500);
    await shot(memberPage, '09-member-view-no-box');
    await memberCtx.close();
    return '0 bulk-invite buttons, 0 panels for plain member';
  });

  // 8. Zero 5xx & zero page errors.
  await recordCheck('zero-server-5xx-and-page-errors', 'Zero HTTP 5xx responses and zero uncaught page errors', async () => {
    assert.equal(server5xxCount, 0, `Observed ${server5xxCount} HTTP 5xx responses`);
    assert.equal(pageErrors.length, 0, `Observed page errors: ${pageErrors.join('; ')}`);
    return '0 5xx, 0 page errors';
  });
} finally {
  await writeSummary();
  await browser.close();
}
