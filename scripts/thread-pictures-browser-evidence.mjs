// Browser evidence for #777: pictures in thread replies show in place in the
// thread side panel, fetched with the viewer's sign-in from /api/files/<id>;
// other files stay download chips. Clicking a picture opens it full size;
// Escape closes the preview first and leaves the thread open; moving to
// another thread closes the preview, and coming back does not reopen it.
// Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-thread-pictures-evidence.ts). The pictures are
// drawn here (tiles, a roof, nothing real) and Owen uploads them, with a small
// made-up PDF, through the real upload route before Mia signs in.
//
// One continuous captioned video (desktop, light) plus an unrecorded shot of
// the thread at phone width. Every screenshot is taken only after what it shows
// has been checked in the page; every picture request is checked too.
// summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_THREAD_PICTURES_FIXTURE_PATH;
const output = process.env.DEFT_THREAD_PICTURES_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owen, mia } = fixture.people;
const { kitchen, roof } = fixture.threads;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const apiOrigin = new URL(apiBase).origin;
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const PICTURE = { width: 900, height: 600 };
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const fileRequests = [];
const imageRequests = [];
const uploaded = {};
const replies = {};
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};

// ---------- Made-up files: two drawn pictures and a one-page PDF ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
/** A truecolour PNG, each pixel from paint(x, y) -> [r, g, b]. */
function drawPng({ width, height }, paint) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const at = y * stride + 1 + x * 3;
      raw[at] = r; raw[at + 1] = g; raw[at + 2] = b;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
// A tiled kitchen wall over a wooden counter, with a crack ringed in red.
const kitchenPng = drawPng(PICTURE, (x, y) => {
  const ring = Math.hypot(x - 460, y - 240);
  if (ring > 86 && ring < 94) return [220, 50, 47];
  if (x >= 400 && x <= 520 && Math.abs((y - 180) - 0.9 * (x - 400) + 6 * Math.sin(x / 9)) < 2.2) return [70, 70, 75];
  if (y >= 480) return (y - 480) % 24 < 2 ? [120, 82, 52] : [156, 110, 72];
  const row = Math.floor(y / 50);
  const tx = (x + (row % 2 ? 37 : 0)) % 75;
  if (y % 50 < 3 || tx < 3) return [196, 198, 192];
  return (Math.floor((x + (row % 2 ? 37 : 0)) / 75) + row) % 2 ? [236, 240, 236] : [224, 233, 240];
});
// A roof under a blue sky, with a brick chimney and a silver flashing band.
const roofPng = drawPng(PICTURE, (x, y) => {
  if (x >= 545 && x <= 675 && y >= 300 && y <= 330) return y % 6 < 1 ? [160, 166, 172] : [198, 203, 208];
  if (x >= 560 && x <= 660 && y >= 120 && y < 300) {
    const brickRow = Math.floor((y - 120) / 20);
    const bx = (x - 560 + (brickRow % 2 ? 20 : 0)) % 40;
    return (y - 120) % 20 < 2 || bx < 2 ? [205, 195, 180] : [165, 75, 55];
  }
  if (y >= 220 + Math.abs(x - 450) * 0.12) {
    const shingleRow = Math.floor(y / 30);
    const sx = (x + (shingleRow % 2 ? 22 : 0)) % 44;
    return y % 30 < 3 || sx < 2 ? [58, 61, 68] : [88, 93, 104];
  }
  return [Math.round(130 + y * 0.25), Math.round(185 + y * 0.12), 236];
});
/** A one-page PDF saying it is a made-up example. */
function makePdf(lines) {
  const text = lines.map((line, index) => `BT /F1 ${index === 0 ? 18 : 12} Tf 72 ${720 - index * 28} Td (${line}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
const notesPdf = makePdf(['Site walk notes', 'Made-up example for a test run. Nothing here is real.', 'Kitchen: one cracked tile by the sink.']);
const FILES = {
  kitchenPicture: { name: 'kitchen-wall.png', type: 'image/png', bytes: kitchenPng },
  roofPicture: { name: 'roof-flashing.png', type: 'image/png', bytes: roofPng },
  notes: { name: 'site-walk-notes.pdf', type: 'application/pdf', bytes: notesPdf },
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

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US',
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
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
  const page = await context.newPage();
  page.on('domcontentloaded', () => {
    const text = captionText.get(page);
    if (text !== undefined) void applyCaption(page, text);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  // Every request for a stored file, with whether it carried the viewer's sign-in.
  page.on('request', (request) => {
    let url;
    try { url = new URL(request.url()); } catch { return; }
    if (request.resourceType() === 'image') imageRequests.push({ journey: name, url: request.url().split('?')[0] });
    if (url.protocol === 'blob:' || !url.pathname.startsWith('/api/files/') || url.pathname.startsWith('/api/files/emoji')) return;
    fileRequests.push((async () => {
      const headers = await request.allHeaders().catch(() => ({}));
      const response = await request.response().catch(() => null);
      return {
        journey: name, method: request.method(), origin: url.origin, path: url.pathname,
        bearer: /^Bearer \S+$/.test(headers.authorization ?? ''), status: response?.status() ?? null,
        // A request the page itself cancelled (its AbortController, e.g. the dev server mounting
        // a picture twice) has no answer; anything else without one fails the check below.
        failure: response ? null : request.failure()?.errorText ?? 'no answer',
        contentType: response ? (await response.allHeaders().catch(() => ({})))['content-type'] ?? null : null,
      };
    })());
  });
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

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

// ---------- Owen uploads the files and replies, through the API, as the app does ----------
let owenToken = null;
async function asOwen(pathname, init = {}) {
  if (!owenToken) {
    const login = await fetch(`${apiBase}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: owen.email, password: fixture.password }) });
    const data = await login.json();
    owenToken = data.accessToken ?? data.access_token;
    if (!login.ok || !owenToken) throw new Error(`Owen's sign-in failed with ${login.status}`);
  }
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${owenToken}`);
  return fetch(`${apiBase}${pathname}`, { ...init, headers });
}
async function owenUploads(key) {
  const file = FILES[key];
  const form = new FormData();
  form.append('file', new Blob([file.bytes], { type: file.type }), file.name);
  const response = await asOwen('/api/upload', { method: 'POST', body: form });
  const body = await response.json().catch(() => ({}));
  check(`Owen uploads ${file.name} through POST /api/upload (201, ready)`,
    response.status === 201 && body.name === file.name && body.type === file.type && body.processing_status === 'ready',
    `${response.status} ${JSON.stringify(body).slice(0, 300)}`);
  uploaded[key] = body.id;
  return body.id;
}
async function owenReplies(thread, content, fileIds) {
  const response = await asOwen(`/api/messages/${fixture.spaceId}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, parent_id: thread.id, file_ids: fileIds }) });
  const posted = await response.json().catch(() => ({}));
  const ids = (posted.files ?? []).map((file) => file.id).sort();
  check(`Owen's reply in "${thread.text}" carries its files (201)`,
    response.status === 201 && posted.parent_id === thread.id && JSON.stringify(ids) === JSON.stringify([...fileIds].sort()),
    `${response.status} ${JSON.stringify(posted).slice(0, 300)}`);
  return posted.id;
}

// ---------- The thread panel ----------
const threadHeading = (page) => page.getByRole('heading', { name: 'Thread', exact: true });
/** The thread side panel: the heading sits in the header, which sits in the panel. */
const threadPanel = (page) => threadHeading(page).locator('xpath=../../..');
const preview = (page) => page.locator('img[alt="Image preview"]');
const closePreview = (page) => page.getByRole('button', { name: 'Close image preview' });
/** The "1 thread reply" button under one channel message. */
const threadButtonFor = (page, text) => page.locator('div')
  .filter({ has: page.getByText(text, { exact: true }) })
  .filter({ has: page.getByRole('button', { name: /thread repl/ }) })
  .last()
  .getByRole('button', { name: /thread repl/ });

/** Waits for the picture in the panel to load; returns what the page shows. */
async function pictureIn(page, alt) {
  const image = threadPanel(page).locator(`img[alt="${alt}"]`);
  await image.waitFor();
  await page.waitForFunction((element) => element.complete && element.naturalWidth > 0, await image.elementHandle());
  return image.evaluate((element) => ({
    src: element.getAttribute('src') ?? '', naturalWidth: element.naturalWidth, naturalHeight: element.naturalHeight,
    width: Math.round(element.getBoundingClientRect().width), right: Math.round(element.getBoundingClientRect().right),
  }));
}
/** The thread shows: its heading, its first message, and nothing else's picture. */
async function expectThread(page, thread, label) {
  await threadPanel(page).getByText(thread.text, { exact: true }).waitFor();
  check(`${label}: one thread panel, headed "Thread", showing "${thread.text}"`,
    await threadHeading(page).count() === 1 && await threadPanel(page).getByText(thread.text, { exact: true }).isVisible());
}
async function expectNoPreview(page, label) {
  await page.waitForTimeout(1200);
  check(`${label}: no full-size preview on screen`, await preview(page).count() === 0 && await closePreview(page).count() === 0,
    `previews ${await preview(page).count()}`);
}
const noBareFileImages = (page) => page.evaluate(() => [...document.querySelectorAll('img')]
  .filter((img) => (img.getAttribute('src') ?? '').includes('/api/files/')).length === 0);

const chatHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
const kitchenThreadHref = `${chatHref}&thread=${encodeURIComponent(kitchen.id)}`;
let failed = null;
try {
  // Owen's replies exist before anyone opens the channel.
  const kitchenPicture = await owenUploads('kitchenPicture');
  const notes = await owenUploads('notes');
  const roofPicture = await owenUploads('roofPicture');
  replies.kitchen = await owenReplies(kitchen, '<p>The cracked tile by the sink, and my walk-through notes.</p>', [kitchenPicture, notes]);
  replies.roof = await owenReplies(roof, '<p>Flashing is lifting at the chimney corner.</p>', [roofPicture]);
  const linked = await query(`SELECT ma.message_id, f.id, f.filename, f.mime_type, f.detected_mime_type, f.processing_status
    FROM message_attachments ma JOIN files f ON f.id = ma.file_id AND f.org_id = ma.org_id WHERE ma.org_id = $1 ORDER BY f.filename`, [fixture.orgId]);
  check('The database links each file to its reply, stored and ready',
    linked.length === 3 && linked.every((row) => row.processing_status === 'ready' && row.mime_type === row.detected_mime_type)
      && linked.filter((row) => row.message_id === replies.kitchen).length === 2
      && linked.filter((row) => row.message_id === replies.roof).length === 1, JSON.stringify(linked));

  // The dev server compiles each page on its first visit; visit them once, unrecorded, as Owen.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, owen);
    for (const url of [chatHref, kitchenThreadHref]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('thread-pictures', {}, async (page) => {
    await caption(page, `Fernhill Renovations, a made-up workspace. In #${fixture.spaceName}, ${owen.name} replied in a thread with a photo and a PDF.`);
    await signIn(page, mia);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const kitchenButton = threadButtonFor(page, kitchen.text);
    await kitchenButton.waitFor();
    await threadButtonFor(page, roof.text).waitFor();
    check(`${mia.name} sees both of ${owen.name}'s threads, one reply each`,
      /1 thread reply/.test(await kitchenButton.innerText()) && /1 thread reply/.test(await threadButtonFor(page, roof.text).innerText()));

    // 1. The thread: the photo in place, the PDF a download.
    await caption(page, `${mia.name} opens the kitchen thread: the photo shows in place; the PDF stays a download.`);
    await kitchenButton.click();
    await expectThread(page, kitchen, 'The kitchen thread opens');
    const inThread = await pictureIn(page, FILES.kitchenPicture.name);
    check('The photo shows in the thread from a blob: address, at its real size',
      inThread.src.startsWith('blob:') && inThread.naturalWidth === PICTURE.width && inThread.naturalHeight === PICTURE.height, JSON.stringify(inThread));
    const chip = threadPanel(page).getByRole('button', { name: new RegExp(FILES.notes.name.replace(/[.-]/g, '\\$&')) });
    check('The PDF is a download chip, not a picture',
      await chip.isVisible() && await threadPanel(page).locator(`img[alt="${FILES.notes.name}"]`).count() === 0);
    check('No picture on the page points at /api/files directly', await noBareFileImages(page));
    await shot(page, 'thread-photo-in-place');

    // 2. Full size.
    await caption(page, `${mia.name} clicks the photo: it opens full size.`);
    await threadPanel(page).locator(`img[alt="${FILES.kitchenPicture.name}"]`).click();
    await preview(page).waitFor();
    await page.waitForFunction((element) => element.complete && element.naturalWidth > 0, await preview(page).elementHandle());
    const big = await preview(page).evaluate((element) => ({ src: element.getAttribute('src') ?? '', width: Math.round(element.getBoundingClientRect().width) }));
    check('The preview shows the same photo, larger than in the thread',
      big.src === inThread.src && big.width > inThread.width && await closePreview(page).isVisible(), `${JSON.stringify(big)} vs ${inThread.width}`);
    await shot(page, 'photo-full-size');

    // 3. Escape closes the preview, not the thread.
    await caption(page, 'Escape closes the photo. The thread stays open.');
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    await expectNoPreview(page, 'After Escape');
    await expectThread(page, kitchen, 'After Escape the thread is still open');
    check('After Escape the photo is still in place in the thread', (await pictureIn(page, FILES.kitchenPicture.name)).src.startsWith('blob:'));
    await shot(page, 'escape-keeps-thread');

    // 4. Moving to another thread closes the preview. The preview covers the
    // page, so Mia moves with the keyboard: focus "1 thread reply", Enter.
    await caption(page, `${mia.name} opens the photo again, then moves to the roof thread with the keyboard. The photo closes.`);
    await threadPanel(page).locator(`img[alt="${FILES.kitchenPicture.name}"]`).click();
    await preview(page).waitFor();
    check('The preview is open again before the move', await preview(page).isVisible());
    await threadButtonFor(page, roof.text).focus();
    await page.keyboard.press('Enter');
    await expectThread(page, roof, 'The roof thread opens');
    await expectNoPreview(page, 'In the roof thread');
    const roofShown = await pictureIn(page, FILES.roofPicture.name);
    check('The roof thread shows its own photo, and not the kitchen one',
      roofShown.src.startsWith('blob:') && await threadPanel(page).locator(`img[alt="${FILES.kitchenPicture.name}"]`).count() === 0, JSON.stringify(roofShown));
    await shot(page, 'other-thread-no-preview');

    // 5. Back to the kitchen thread: the preview stays closed.
    await caption(page, 'Back in the kitchen thread, the photo does not open again by itself.');
    await threadButtonFor(page, kitchen.text).click();
    await expectThread(page, kitchen, 'Back in the kitchen thread');
    check('Back in the kitchen thread the photo is in place', (await pictureIn(page, FILES.kitchenPicture.name)).src.startsWith('blob:'));
    await expectNoPreview(page, 'Back in the kitchen thread');
    check('No picture on the page points at /api/files directly (end of the video)', await noBareFileImages(page));
    await shot(page, 'back-no-preview');
  });

  // The thread at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, mia);
    await page.goto(kitchenThreadHref, { waitUntil: 'domcontentloaded' });
    await expectThread(page, kitchen, 'Phone: the kitchen thread');
    const shown = await pictureIn(page, FILES.kitchenPicture.name);
    check('Phone: the photo shows in place from a blob: address and fits the screen',
      shown.src.startsWith('blob:') && shown.right <= PHONE.width + 1, JSON.stringify(shown));
    check('Phone: the PDF is a download chip',
      await threadPanel(page).getByRole('button', { name: new RegExp(FILES.notes.name.replace(/[.-]/g, '\\$&')) }).isVisible());
    await expectNoPreview(page, 'Phone');
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-thread-photo');
  });

  // Every picture came from /api/files/<id> with the viewer's sign-in.
  const requests = (await Promise.all(fileRequests)).filter((entry) => entry.method !== 'OPTIONS');
  const forFile = (id) => requests.filter((entry) => entry.path === `/api/files/${encodeURIComponent(id)}`);
  const mine = requests.filter((entry) => entry.journey !== 'warm-up');
  check('Mia\'s browser fetched both photos from /api/files/<id>',
    forFile(uploaded.kitchenPicture).some((entry) => entry.journey === 'thread-pictures')
      && forFile(uploaded.roofPicture).some((entry) => entry.journey === 'thread-pictures')
      && forFile(uploaded.kitchenPicture).some((entry) => entry.journey === 'phone'), JSON.stringify(requests));
  const cancelledByPage = (entry) => entry.status === null && /ERR_ABORTED/.test(entry.failure ?? '');
  check('Every /api/files request went to the API with a Bearer sign-in and got 200 (or was cancelled by the page)',
    requests.length > 0 && requests.every((entry) => entry.method === 'GET' && entry.origin === apiOrigin && entry.bearer
      && (entry.status === 200 || cancelledByPage(entry))),
    JSON.stringify(requests));
  check('Each photo was answered 200 at least once in each journey that showed it',
    [[uploaded.kitchenPicture, 'thread-pictures'], [uploaded.roofPicture, 'thread-pictures'], [uploaded.kitchenPicture, 'phone']]
      .every(([id, journey]) => forFile(id).some((entry) => entry.journey === journey && entry.status === 200)),
    JSON.stringify(requests));
  check('The photos came back as PNG pictures',
    [...forFile(uploaded.kitchenPicture), ...forFile(uploaded.roofPicture)].filter((entry) => entry.status !== null)
      .every((entry) => (entry.contentType ?? '').startsWith('image/png')),
    JSON.stringify(requests));
  check('The PDF was never fetched: it stays a chip until someone downloads it', forFile(uploaded.notes).length === 0, JSON.stringify(mine));
  check('No picture loaded straight from the API as an image request',
    imageRequests.every((entry) => !entry.url.startsWith(`${apiOrigin}/`)), JSON.stringify(imageRequests.slice(0, 20)));
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const requests = await Promise.all(fileRequests).catch(() => []);
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 777,
    uploaded, replies,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, fileRequests: requests, checks,
  }, null, 2));
  await writeFile(path.join(output, 'made-up-files.txt'), [
    'The pictures and the PDF in this evidence are made up: drawn by scripts/thread-pictures-browser-evidence.mjs',
    '(tiles, a roof, a one-page PDF). No real photo or document is used. The workspace and people are invented.',
    '',
  ].join('\n'));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Thread-pictures evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
