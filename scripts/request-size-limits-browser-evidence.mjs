import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const fixturePath = process.env.DEFT_SIZE_LIMITS_FIXTURE_PATH;
const output = process.env.DEFT_SIZE_LIMITS_EVIDENCE_DIR;
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';

const ONE_MIB = 1024 * 1024;
const WEBHOOK_LIMIT_BYTES = ONE_MIB;
const UPLOAD_LIMIT_BYTES = 50 * ONE_MIB + ONE_MIB;
const CLIP_LIMIT_BYTES = 50 * ONE_MIB + ONE_MIB;

const MIN_VIDEO_SEC = 30;
const MAX_VIDEO_SEC = 120;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const CAPTION_ID = '__deft_size_limits_caption__';

if (!fixturePath || !output) {
  throw new Error('DEFT_SIZE_LIMITS_FIXTURE_PATH and DEFT_SIZE_LIMITS_EVIDENCE_DIR are required');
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

const httpChecks = {
  upload_over_limit_413: null,
  clip_over_limit_413: null,
  webhook_over_limit_413: null,
  webhook_under_limit_signed_200: null,
  signed_out_upload_401: null,
  signed_out_clip_401: null,
};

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

/**
 * Sends a real HTTP/1.1 request that handles immediate 413/401 early responses
 * cleanly even when the declared Content-Length is larger than what is written.
 */
function rawHttpPost(urlString, { headers = {}, bodyBuffer = null, declaredLength = null }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const reqHeaders = { connection: 'close', ...headers };
    if (declaredLength !== null) {
      reqHeaders['content-length'] = String(declaredLength);
    } else if (bodyBuffer !== null) {
      reqHeaders['content-length'] = String(bodyBuffer.byteLength);
    }
    let settled = false;
    const req = http.request(
      {
        agent: false,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON response body
          }
          req.destroy();
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (bodyBuffer !== null && declaredLength === null) {
      req.end(bodyBuffer);
    } else if (bodyBuffer !== null && declaredLength !== null) {
      // Write an initial chunk so the server sees a non-empty body stream immediately,
      // while bodyLimit rejects on Content-Length without buffering the full payload.
      req.write(bodyBuffer);
    } else {
      req.end();
    }
  });
}

async function signIn(page, email, caption) {
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.setItem('deft-theme', 'light');
    document.documentElement.classList.remove('dark');
    document.documentElement.classList.add('light');
  });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await setCaption(page, caption);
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

async function writeSummary() {
  const passed = checks.filter((c) => c.pass).length;
  const summary = {
    feature: 'request-body-size-limits',
    pr: 745,
    passed,
    total: checks.length,
    server5xxCount,
    http_checks: httpChecks,
    checks,
    screenshots,
    videos,
    pageErrors,
    consoleErrors,
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
  ],
});

let accessToken = null;
const videoStartMs = Date.now();

try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['microphone'],
    recordVideo: { dir: videosDir, size: { width: 1280, height: 800 } },
  });
  const page = await context.newPage();

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Browser logs expected 413 network rejections to console as resource errors; ignore those.
      if (!text.includes('status of 413')) {
        consoleErrors.push(text);
      }
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 500) {
      server5xxCount += 1;
    }
  });

  // 1. Sign in as synthetic user Clara Sato and open the space.
  await recordCheck('sign-in-and-open-space', 'Synthetic user signs in and opens #release-uploads space', async () => {
    accessToken = await signIn(page, fixture.user.email, 'Signing in as synthetic user Clara Sato (Harbor Studio)');
    assert.ok(accessToken, 'Expected access token after login');
    await page.goto(`${webBase}/chat?space=${fixture.spaceId}`, { waitUntil: 'domcontentloaded' });
    await page.locator('[contenteditable="true"]').first().waitFor({ state: 'visible', timeout: 20_000 });
    await setCaption(page, 'Opened #release-uploads — ready to verify upload and clip limits');
    await hold(page, 2500);
    await shot(page, '01-space-ready');
    return `space=${fixture.spaceId}`;
  });

  // 2. Signed-in normal file upload (under limit) succeeds and appears in space message.
  await recordCheck('upload-under-limit', 'Signed-in upload under 50 MB succeeds and renders in space timeline', async () => {
    await setCaption(page, 'Uploading normal attachment release-summary.txt (under limit)');
    const uploadResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/upload',
      { timeout: 20_000 },
    );
    await page.locator('input[type="file"]').first().setInputFiles(fixture.files.smallUploadPath);
    const uploadRes = await uploadResponsePromise;
    assert.equal(uploadRes.status(), 201, `Expected 201 for normal upload, got ${uploadRes.status()}`);

    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await editor.fill('Attached release-summary.txt for the 166 check.');
    await hold(page, 1200);
    await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();

    await page.getByText(fixture.files.smallUploadName, { exact: false }).first().waitFor({ state: 'visible', timeout: 15_000 });
    await setCaption(page, 'Normal file upload succeeded (201) and appears in the space message');
    await hold(page, 3500);
    await shot(page, '02-upload-under-limit-success');
    return `HTTP 201, visible=${fixture.files.smallUploadName}`;
  });

  // 3. Signed-in upload just over 51 MiB limit is refused with 413 and visible size message on screen.
  await recordCheck('upload-over-limit-ui', 'Upload just over limit returns 413 FILE_TOO_LARGE and shows size message on screen', async () => {
    await setCaption(page, 'Uploading oversized-upload.png (51 MiB + 1 byte — just over body limit)');
    const uploadResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/upload',
      { timeout: 30_000 },
    );
    await page.locator('input[type="file"]').first().setInputFiles(fixture.files.oversizedUploadPath);
    const uploadRes = await uploadResponsePromise;
    assert.equal(uploadRes.status(), 413, `Expected 413 for oversized upload, got ${uploadRes.status()}`);
    const payload = await uploadRes.json().catch(() => null);
    if (payload) {
      assert.equal(payload.code, 'FILE_TOO_LARGE');
    }

    const errorBanner = page.getByText('File too large (max 50MB)').first();
    await errorBanner.waitFor({ state: 'visible', timeout: 15_000 });
    await setCaption(page, 'Oversized upload refused: HTTP 413 FILE_TOO_LARGE ("File too large (max 50MB)")');
    await hold(page, 4000);
    await shot(page, '03-upload-over-limit-refused');

    const uploadHttpCheck = await rawHttpPost(`${apiBase}/api/upload`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'content-type': 'multipart/form-data; boundary=----DeftOversizeUploadCheck',
      },
      bodyBuffer: Buffer.from('x', 'utf8'),
      declaredLength: UPLOAD_LIMIT_BYTES + 1,
    });
    assert.equal(uploadHttpCheck.status, 413);
    assert.equal(uploadHttpCheck.json?.code, 'FILE_TOO_LARGE');

    httpChecks.upload_over_limit_413 = {
      status: uploadRes.status(),
      code: payload?.code ?? uploadHttpCheck.json?.code,
      error: payload?.error ?? uploadHttpCheck.json?.error,
      bytes: fixture.files.oversizedUploadBytes,
      via: 'browser-ui+http',
    };

    // Dismiss error banner cleanly before clip checks.
    const dismissBtn = errorBanner.locator('..').locator('button').first();
    await dismissBtn.click().catch(() => {});
    await hold(page, 1000);
    return `HTTP ${uploadRes.status()} ${httpChecks.upload_over_limit_413.code}: ${httpChecks.upload_over_limit_413.error}`;
  });

  // 4. Signed-in normal clip (under limit) succeeds and appears in space timeline.
  await recordCheck('clip-under-limit', 'Signed-in audio clip under 50 MB posts cleanly and renders in space', async () => {
    await setCaption(page, 'Recording a normal voice clip under 50 MB');
    await page.locator('button[title="Record audio clip"]').click();
    const sendClipBtn = page.getByRole('button', { name: 'Send voice message' });
    await sendClipBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 3000);

    const clipResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/clips',
      { timeout: 20_000 },
    );
    await sendClipBtn.click();
    const clipRes = await clipResponsePromise;
    assert.equal(clipRes.status(), 201, `Expected 201 for normal clip, got ${clipRes.status()}`);
    const clipBody = await clipRes.json();

    const clipCard = page.getByText(/Audio clip|Clip processing failed/i).first();
    const visibleImmediately = await clipCard.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false);
    if (!visibleImmediately) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await clipCard.waitFor({ state: 'visible', timeout: 15_000 });
    }
    const listRes = await fetch(`${apiBase}/api/clips/space/${fixture.spaceId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(listRes.status, 200, `Expected 200 on GET /api/clips/space/:spaceId, got ${listRes.status}`);
    const clipList = await listRes.json();
    assert.ok(Array.isArray(clipList) && clipList.some((c) => c.id === clipBody.id), 'Posted clip must appear in GET /api/clips/space/:spaceId');

    await setCaption(page, 'Normal audio clip succeeded (201) and posted in the space timeline');
    await hold(page, 3500);
    await shot(page, '04-clip-under-limit-success');
    return `HTTP 201, clip_id=${clipBody.id}, listed=true`;
  });

  // 5. Signed-in clip just over 51 MiB limit is refused with 413 and visible size message on screen.
  await recordCheck('clip-over-limit-ui', 'Clip just over limit returns 413 FILE_TOO_LARGE and shows size message on screen', async () => {
    await setCaption(page, 'Testing oversized audio clip (51 MiB + 1 byte — just over body limit)');

    // One-shot MediaRecorder stop hook: emits a 51 MiB + 1 byte WebM blob for this recording only
    // so ClipRecorder sends a real oversized POST /api/clips to the live API.
    await page.evaluate((oversizeBytes) => {
      const origStop = MediaRecorder.prototype.stop;
      let armed = true;
      MediaRecorder.prototype.stop = function (...args) {
        if (!armed) return origStop.apply(this, args);
        armed = false;
        const buf = new Uint8Array(oversizeBytes);
        buf[0] = 0x1a;
        buf[1] = 0x45;
        buf[2] = 0xdf;
        buf[3] = 0xa3;
        const bigBlob = new Blob([buf], { type: 'audio/webm' });
        if (typeof this.ondataavailable === 'function') {
          this.ondataavailable({ data: bigBlob });
        }
        if (typeof this.onstop === 'function') {
          this.onstop(new Event('stop'));
        }
      };
    }, CLIP_LIMIT_BYTES + 1);

    await page.locator('button[title="Record audio clip"]').click();
    const sendClipBtn = page.getByRole('button', { name: 'Send voice message' });
    await sendClipBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await hold(page, 2000);

    const clipResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/clips',
      { timeout: 30_000 },
    );
    await sendClipBtn.click();
    const clipRes = await clipResponsePromise;
    assert.equal(clipRes.status(), 413, `Expected 413 for oversized clip, got ${clipRes.status()}`);
    const clipPayload = await clipRes.json().catch(() => null);
    if (clipPayload) {
      assert.equal(clipPayload.code, 'FILE_TOO_LARGE');
    }

    const clipError = page.getByText('Clip too large (max 50MB)').first();
    await clipError.waitFor({ state: 'visible', timeout: 15_000 });
    await setCaption(page, 'Oversized clip refused: HTTP 413 FILE_TOO_LARGE ("Clip too large (max 50MB)")');
    await hold(page, 4000);
    await shot(page, '05-clip-over-limit-refused');

    const clipHttpCheck = await rawHttpPost(`${apiBase}/api/clips`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'content-type': 'multipart/form-data; boundary=----DeftOversizeClipCheck',
      },
      bodyBuffer: Buffer.from('x', 'utf8'),
      declaredLength: CLIP_LIMIT_BYTES + 1,
    });
    assert.equal(clipHttpCheck.status, 413);
    assert.equal(clipHttpCheck.json?.code, 'FILE_TOO_LARGE');

    httpChecks.clip_over_limit_413 = {
      status: clipRes.status(),
      code: clipPayload?.code ?? clipHttpCheck.json?.code,
      error: clipPayload?.error ?? clipHttpCheck.json?.error,
      bytes: CLIP_LIMIT_BYTES + 1,
      via: 'browser-ui+http',
    };

    await page.getByRole('button', { name: 'Dismiss' }).click().catch(() => {});
    await hold(page, 1000);
    return `HTTP ${clipRes.status()} ${httpChecks.clip_over_limit_413.code}: ${httpChecks.clip_over_limit_413.error}`;
  });

  // 6. Public webhook over 1 MiB -> 413 (plus normal small signed webhook -> 200).
  await recordCheck('webhook-over-limit-413', 'Public webhook over 1 MB returns 413 PAYLOAD_TOO_LARGE', async () => {
    await setCaption(page, 'Verifying public webhook > 1 MB returns 413 and signed-out upload returns 401');
    const prefix = '{"event":"oversize","pad":"';
    const suffix = '"}';
    const padLen = WEBHOOK_LIMIT_BYTES + 1 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const overWebhookBody = Buffer.from(`${prefix}${'a'.repeat(padLen)}${suffix}`, 'utf8');
    assert.equal(overWebhookBody.byteLength, WEBHOOK_LIMIT_BYTES + 1);

    const res = await rawHttpPost(`${apiBase}/api/agent-webhooks/${fixture.webhook.slug}`, {
      headers: { 'content-type': 'application/json' },
      bodyBuffer: overWebhookBody,
    });
    assert.equal(res.status, 413, `Expected 413 for >1MB webhook, got ${res.status} (${res.text})`);
    assert.equal(res.json?.code, 'PAYLOAD_TOO_LARGE');
    httpChecks.webhook_over_limit_413 = {
      status: res.status,
      code: res.json?.code,
      error: res.json?.error,
      bytes: overWebhookBody.byteLength,
    };
    return `HTTP ${res.status} ${res.json?.code}: ${res.json?.error}`;
  });

  await recordCheck('webhook-under-limit-signed-200', 'Normal small signed webhook dispatches cleanly (200)', async () => {
    const raw = JSON.stringify({ event: 'deploy.ok', release: '166' });
    const sig = `sha256=${createHmac('sha256', fixture.webhook.hmacKey).update(raw).digest('hex')}`;
    const res = await rawHttpPost(`${apiBase}/api/agent-webhooks/${fixture.webhook.slug}`, {
      headers: {
        'content-type': 'application/json',
        'x-deft-webhook-signature': sig,
      },
      bodyBuffer: Buffer.from(raw, 'utf8'),
    });
    assert.equal(res.status, 200, `Expected 200 for signed small webhook, got ${res.status} (${res.text})`);
    assert.equal(res.json?.accepted, true);
    assert.equal(res.json?.auth_method, 'hmac');
    httpChecks.webhook_under_limit_signed_200 = {
      status: res.status,
      accepted: res.json?.accepted,
      auth_method: res.json?.auth_method,
    };
    return `HTTP 200 accepted=true auth_method=hmac`;
  });

  // 7. Signed-out upload (and signed-out clip) -> 401 before body buffering.
  await recordCheck('signed-out-upload-401', 'Signed-out POST /api/upload returns 401 NO_TOKEN', async () => {
    const res = await rawHttpPost(`${apiBase}/api/upload`, {
      headers: { 'content-type': 'multipart/form-data; boundary=----DeftSignedOutUpload' },
      bodyBuffer: Buffer.from('unauthenticated-body', 'utf8'),
      declaredLength: UPLOAD_LIMIT_BYTES + 1,
    });
    assert.equal(res.status, 401, `Expected 401 for signed-out upload, got ${res.status} (${res.text})`);
    assert.equal(res.json?.code, 'NO_TOKEN');
    httpChecks.signed_out_upload_401 = {
      status: res.status,
      code: res.json?.code,
      error: res.json?.error,
    };
    return `HTTP ${res.status} ${res.json?.code}: ${res.json?.error}`;
  });

  await recordCheck('signed-out-clip-401', 'Signed-out POST /api/clips returns 401 NO_TOKEN', async () => {
    const res = await rawHttpPost(`${apiBase}/api/clips`, {
      headers: { 'content-type': 'multipart/form-data; boundary=----DeftSignedOutClip' },
      bodyBuffer: Buffer.from('unauthenticated-clip', 'utf8'),
      declaredLength: CLIP_LIMIT_BYTES + 1,
    });
    assert.equal(res.status, 401, `Expected 401 for signed-out clip, got ${res.status} (${res.text})`);
    assert.equal(res.json?.code, 'NO_TOKEN');
    httpChecks.signed_out_clip_401 = {
      status: res.status,
      code: res.json?.code,
      error: res.json?.error,
    };
    return `HTTP ${res.status} ${res.json?.code}: ${res.json?.error}`;
  });

  // Ensure the recorded video reaches >= 34s comfortably before closing context.
  await setCaption(page, 'All checks passed: normal upload & clip OK; 3x 413 size limits; signed-out 401');
  const elapsedMs = Date.now() - videoStartMs;
  if (elapsedMs < 35_000) {
    await hold(page, 35_000 - elapsedMs);
  } else {
    await hold(page, 2000);
  }
  await shot(page, '06-final-space-state');

  await saveVideo(page, '01-request-size-limits-desktop.webm');

  await recordCheck('zero-server-5xx-and-page-errors', 'Zero HTTP 5xx responses and zero uncaught page errors', async () => {
    assert.equal(server5xxCount, 0, `Observed ${server5xxCount} HTTP 5xx responses`);
    assert.equal(pageErrors.length, 0, `Observed page errors: ${pageErrors.join('; ')}`);
    return '0 5xx, 0 page errors';
  });
} finally {
  await writeSummary();
  await browser.close();
}
