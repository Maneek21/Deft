// Browser evidence for #844: a voice message is sent with the length that was
// recorded, the chat shows that length (0:03, not 0:00), and it plays: its
// progress bar moves and a click on the bar seeks, with a real browser
// recording whose file reports no length. Cancel sends nothing.
// Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-voice-clip-evidence.ts). The voice is
// Chromium's fake microphone (a test tone); nobody real is recorded.
//
// One continuous captioned video (desktop, light) plus an unrecorded shot of
// the message at phone width. Every screenshot is taken only after what it
// shows has been checked in the page or the database. summary.json lists each
// check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_VOICE_CLIP_FIXTURE_PATH;
const output = process.env.DEFT_VOICE_CLIP_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { nora, leo } = fixture.people;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const chatHref = `${base}/chat?space=${encodeURIComponent(fixture.spaceId)}`;
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2000;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 25;
const VIDEO_MAX_SECONDS = 90;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const facts = {};
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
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
const shot = async (page, name, hold = HOLD_MS) => {
  await page.waitForTimeout(hold);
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

// The fake microphone plays a test tone; audio may play with no gesture so the
// headless run does not depend on autoplay rules.
const browser = await chromium.launch({
  headless: true, slowMo: SLOW_MO_MS,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});

async function journey(name, { video = true, viewport = DESKTOP } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', permissions: ['microphone'],
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript(() => { try { localStorage.setItem('deft-theme', 'light'); } catch { /* storage not ready */ } });
  // Keep each audio element the page makes, so the check reads where playback really is.
  await context.addInitScript(() => {
    const NativeAudio = window.Audio;
    window.__audios = [];
    window.Audio = function Audio(...args) { const element = new NativeAudio(...args); window.__audios.push(element); return element; };
    window.Audio.prototype = NativeAudio.prototype;
  });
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

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
const clipRows = () => query(
  `SELECT c.id, c.duration_s, c.message_id, m.metadata->>'clip_duration_s' AS card_seconds, m.metadata->>'clip_status' AS card_status
     FROM clips c LEFT JOIN messages m ON m.id = c.message_id WHERE c.org_id = $1 ORDER BY c.created_at`, [fixture.orgId]);
const progressPercent = (page) => page.locator('[data-clip-progress]').first().evaluate((el) => parseFloat(el.style.width) || 0);
const recorderTimer = (page, text) => page.getByText(text, { exact: true }).first();

let failed = null;
try {
  // Warm the dev server so the first journey's clock does not include compiling.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, nora);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await page.getByTitle('Record audio clip').waitFor();
  });

  await journey('voice-message', {}, async (page) => {
    await signIn(page, nora);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await page.getByTitle('Record audio clip').waitFor();
    await caption(page, `Kestrel Builders, a made-up workspace. ${nora.name} opens #${fixture.spaceName}. The microphone is the browser's test tone.`);

    // Cancel sends nothing.
    await caption(page, `${nora.name} starts a voice message, then presses Cancel.`);
    await page.getByTitle('Record audio clip').click();
    await recorderTimer(page, '0:02').waitFor();
    await page.getByRole('button', { name: 'Cancel recording' }).click();
    await page.getByTitle('Record audio clip').waitFor();
    await page.waitForTimeout(2000);
    check('Cancel sends nothing: no clip was stored', (await clipRows()).length === 0, JSON.stringify(await clipRows()));

    // A 3-second voice message.
    await caption(page, `${nora.name} records again for 3 seconds and presses Send.`);
    await page.getByTitle('Record audio clip').click();
    await recorderTimer(page, '0:03').waitFor();
    await page.getByRole('button', { name: 'Send voice message' }).click();
    await page.getByRole('button', { name: 'Play voice message' }).first().waitFor();
    let rows = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      rows = await clipRows();
      if (rows.length === 1 && rows[0].card_seconds !== null) break;
      await page.waitForTimeout(1000);
    }
    facts.clip = rows[0] ?? null;
    check('One voice message was stored', rows.length === 1, JSON.stringify(rows));
    const stored = Number(rows[0].duration_s);
    check('The stored length is the 3 seconds recorded (3, or 4 on a slow click)', stored === 3 || stored === 4, JSON.stringify(rows[0]));
    check('The chat message carries the same length', Number(rows[0].card_seconds) === stored, JSON.stringify(rows[0]));
    const shown = `0:0${stored}`;
    await page.getByText(`· ${shown}`, { exact: true }).first().waitFor();
    check(`The message in the chat shows ${shown}, not 0:00`, !(await pageText(page)).includes('· 0:00'), shown);
    await caption(page, `The message shows its length: ${shown}.`);
    await shot(page, 'sent-shows-length');

    // Leo plays it: the bar moves, and a click on the bar seeks in the real recording.
    await signIn(page, leo);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await page.getByText(`· ${shown}`, { exact: true }).first().waitFor();
    await caption(page, `${leo.name} opens #${fixture.spaceName} and sees ${nora.name}'s voice message: ${shown}.`);
    await caption(page, `${leo.name} presses Play. The progress bar moves.`);
    await page.getByRole('button', { name: 'Play voice message' }).first().click();
    await page.getByRole('button', { name: 'Pause voice message' }).first().waitFor();
    await page.waitForTimeout(900);
    const moving = await progressPercent(page);
    facts.progressWhilePlaying = moving;
    check('Playing, the progress bar moves (between 5% and 95%)', moving > 5 && moving < 95, `${moving}%`);
    await shot(page, 'playing-bar-moves', 0);

    const audioState = () => page.evaluate(() => {
      const audio = window.__audios.at(-1);
      return audio ? { duration: String(audio.duration), currentTime: audio.currentTime, seeking: audio.seeking, paused: audio.paused } : null;
    });
    // Recorded, not asserted: what the browser says the file's length is while it plays
    // (a browser recording usually says Infinity, the case the card's fallback covers).
    facts.audioWhilePlaying = await audioState();
    check('A real audio element is playing the stored recording', facts.audioWhilePlaying && !facts.audioWhilePlaying.paused,
      JSON.stringify(facts.audioWhilePlaying));

    // Pause at once: the message is only 3 seconds long, and a caption takes
    // longer than what is left of it. If it has already ended, it is stopped too.
    const pause = page.getByRole('button', { name: 'Pause voice message' }).first();
    if (await pause.isVisible()) await pause.click().catch(() => {});
    await page.getByRole('button', { name: 'Play voice message' }).first().waitFor();
    await caption(page, `${leo.name} pauses and clicks near the end of the bar. Playback jumps there.`);
    const bar = await page.locator('[data-clip-seek]').first().boundingBox();
    await page.mouse.click(bar.x + bar.width * 0.85, bar.y + bar.height / 2);
    await page.waitForFunction(() => { const audio = window.__audios.at(-1); return audio && !audio.seeking; });
    const sought = await progressPercent(page);
    const after = await audioState();
    facts.progressAfterSeek = sought;
    facts.audioAfterSeek = after;
    check('After a click at 85% of the bar, the bar is at about 85%', sought >= 75 && sought <= 95, `${sought}%`);
    check('The recording itself moved there: playback position is past 70% of the length',
      after.currentTime >= 0.7 * stored && after.currentTime <= stored + 0.5, JSON.stringify(after));
    await shot(page, 'seeked-near-end', 0);
    const resumedAt = Date.now();
    await page.getByRole('button', { name: 'Play voice message' }).first().click();
    await page.getByRole('button', { name: 'Pause voice message' }).first().waitFor();
    await page.getByRole('button', { name: 'Play voice message' }).first().waitFor({ timeout: 10_000 });
    const tail = (Date.now() - resumedAt) / 1000;
    facts.secondsFromSeekToEnd = tail;
    check('Played from there, it finishes in about the time left, not the whole message again',
      tail < stored - after.currentTime + 2, `${tail} s for ${Math.round((stored - after.currentTime) * 10) / 10} s left`);
    await caption(page, `The message plays to the end. Before this change it showed 0:00 and its bar never moved.`);
    await page.waitForTimeout(1500);
  });

  // The message at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, leo);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    const shown = `0:0${Number(facts.clip.duration_s)}`;
    await page.getByText(`· ${shown}`, { exact: true }).first().waitFor();
    check('Phone: the message shows its length', true, shown);
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-voice-message');
  });

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 844,
    facts,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
  await writeFile(path.join(output, 'made-up-data.txt'), [
    'The workspace, people and voice in this evidence are made up. The voice message is the test tone of',
    "Chromium's fake microphone (--use-fake-device-for-media-stream). Nobody real is recorded.",
    '',
  ].join('\n'));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Voice-clip evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
