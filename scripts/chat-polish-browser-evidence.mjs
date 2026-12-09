// Browser evidence for #771: in the sidebar a private channel shows a lock and
// a public channel shows #, for a member and for a guest; the call screen
// (huddle) shows only Mute and Leave, with no "coming soon" Share or Add
// buttons, on a laptop and on a phone. Light and dark. Runs on GitHub Actions
// only, against a made-up workspace
// (apps/api/test/fixtures/seed-chat-polish-evidence.ts), with a fake microphone.
//
// One continuous captioned video (desktop, light) plus unrecorded shots: the
// guest's sidebar, the phone sidebar and call sheet in dark, and the laptop
// call screen in dark. Every screenshot is taken only after what it shows has
// been checked. summary.json lists each check; the process exits non-zero if
// one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_CHAT_POLISH_FIXTURE_PATH;
const output = process.env.DEFT_CHAT_POLISH_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { rosa, gil } = fixture.people;
const { general, siteLeads, budget } = fixture.spaces;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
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

// A fake microphone: the call screen needs one, and no real device exists on CI.
const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

async function journey(name, { video = true, viewport = DESKTOP, theme = 'light' } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', permissions: ['microphone'], colorScheme: theme,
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


const chatHref = (space) => `${base}/chat?space=${encodeURIComponent(space.id)}`;
const DEAD = /coming soon|screen share|invite|^Share$|^Add$/i;

/** The sidebar link of one channel. */
const channelLink = (page, space) => page.locator(`a[href="/chat?space=${space.id}"]`).first();

/** Checks # for a public channel and the lock for a private one. */
async function checkIcons(page, who, spaces, hidden = []) {
  for (const space of spaces) {
    const link = channelLink(page, space);
    await link.waitFor();
    const locks = await link.getByRole('img', { name: 'Private channel', exact: true }).count();
    const hashes = await link.locator('svg.lucide-hash').count();
    if (space.type === 'private') check(`${who}: #${space.name} is private and shows the lock, not #`, locks === 1 && hashes === 0, `lock ${locks}, # ${hashes}`);
    else check(`${who}: #${space.name} is public and shows #, not the lock`, locks === 0 && hashes === 1, `lock ${locks}, # ${hashes}`);
  }
  for (const space of hidden) check(`${who}: #${space.name} is not listed (not a member)`, await page.locator(`a[href="/chat?space=${space.id}"]`).count() === 0);
}

/** Starts a call in the channel and returns once the call controls show. */
async function startCall(page, space) {
  await page.goto(chatHref(space), { waitUntil: 'domcontentloaded' });
  const start = page.getByRole('button', { name: `Start a huddle in ${space.name}`, exact: true });
  await start.waitFor();
  await start.click();
}

/** The visible call buttons, by accessible name. */
const visibleButtons = (scope) => scope.locator('button:visible').evaluateAll((buttons) =>
  buttons.map((button) => (button.getAttribute('aria-label') || button.textContent || '').trim()).filter(Boolean));

async function checkDesktopCall(page, label) {
  // The call bar shows first (collapsed or open); wait for it, then open it.
  const expand = page.getByRole('button', { name: 'Expand huddle', exact: true });
  await expand.or(page.getByRole('button', { name: 'Minimize huddle', exact: true })).first().waitFor();
  if (await expand.isVisible()) await expand.click();
  const panel = page.locator('div.hidden.md\\:block').filter({ has: page.getByRole('button', { name: 'Leave huddle', exact: true }) });
  await panel.getByRole('button', { name: 'Mute huddle microphone', exact: true }).waitFor();
  const names = await visibleButtons(panel);
  check(`${label}: the call screen has Mute and Leave, and no Share, Add, invite or "coming soon"`,
    names.includes('Mute huddle microphone') && names.includes('Leave huddle') && !names.some((name) => DEAD.test(name)), JSON.stringify(names));
  check(`${label}: no disabled (dead) button on the call screen`, await panel.locator('button:disabled').count() === 0);
  check(`${label}: no "coming soon" anywhere on the page`, !(await pageText(page)).toLowerCase().includes('coming soon'));
  return panel;
}

let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, rosa);
    await page.goto(chatHref(general), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);
  });

  await journey('chat-polish', {}, async (page) => {
    await caption(page, `${rosa.name} is in #${general.name} (public), #${siteLeads.name} and #${budget.name} (both private).`);
    await signIn(page, rosa);
    await page.goto(chatHref(general), { waitUntil: 'domcontentloaded' });
    await caption(page, 'In the sidebar, the private channels show a lock; the public one keeps #.');
    await checkIcons(page, rosa.name, [general, siteLeads, budget]);
    await channelLink(page, siteLeads).hover();
    await shot(page, 'sidebar-lock-and-hash');

    await caption(page, `${rosa.name} starts a call in #${general.name} (fake microphone on this test machine).`);
    await startCall(page, general);
    const panel = await checkDesktopCall(page, 'Laptop');
    await caption(page, 'The call screen shows Mute and Leave only. The "coming soon" Share and Invite buttons are gone.');
    await shot(page, 'call-screen-mute-and-leave');

    await caption(page, 'Mute still works.');
    await panel.getByRole('button', { name: 'Mute huddle microphone', exact: true }).click();
    await panel.getByRole('button', { name: 'Unmute huddle microphone', exact: true }).waitFor();
    check('Mute works: the button now says Unmute', true);
    await page.waitForTimeout(1200);
    await panel.getByRole('button', { name: 'Unmute huddle microphone', exact: true }).click();
    await panel.getByRole('button', { name: 'Mute huddle microphone', exact: true }).waitFor();

    await caption(page, 'Leave ends the call.');
    await panel.getByRole('button', { name: 'Leave huddle', exact: true }).click();
    await page.getByRole('button', { name: `Start a huddle in ${general.name}`, exact: true }).waitFor();
    check('Leave works: the call is over and the channel offers a new one', await page.getByRole('button', { name: 'Leave huddle', exact: true }).count() === 0);
    await caption(page, `Back in #${general.name}: the call is over and the header offers a new one.`);
    await channelLink(page, siteLeads).hover();
    await caption(page, `#${siteLeads.name} and #${budget.name} keep their lock; #${general.name} keeps #.`);
    await checkIcons(page, `${rosa.name}, after the call`, [general, siteLeads, budget]);
    await page.waitForTimeout(2000);
  });

  // A guest sees the same lock and #, only for channels they are in (unrecorded).
  await journey('guest', { video: false }, async (page) => {
    await signIn(page, gil);
    await page.goto(chatHref(general), { waitUntil: 'domcontentloaded' });
    await checkIcons(page, `${gil.name} (guest)`, [general, siteLeads], [budget]);
    await shot(page, 'guest-sidebar-lock-and-hash');
  });

  // Phone, dark: the sidebar and the call sheet (unrecorded).
  await journey('phone-dark', { video: false, viewport: PHONE, theme: 'dark' }, async (page) => {
    await signIn(page, rosa);
    await page.goto(chatHref(general), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    check('Phone: the page is dark', true);
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    await checkIcons(page, 'Phone', [general, siteLeads, budget]);
    await shot(page, 'phone-dark-sidebar');
    await page.keyboard.press('Escape');

    await startCall(page, general);
    const open = page.getByRole('button', { name: `Open huddle in ${general.name}`, exact: true });
    const sheet = page.getByRole('dialog', { name: `Huddle in #${general.name}` });
    await open.or(sheet).first().waitFor();
    if (!(await sheet.isVisible())) await open.click();
    await sheet.getByRole('button', { name: 'Mute', exact: true }).waitFor();
    const names = await visibleButtons(sheet);
    check('Phone: the call sheet has Mute and Leave, and no Share, Add, invite or "coming soon"',
      names.includes('Mute') && names.some((name) => /^Leave/.test(name)) && !names.some((name) => DEAD.test(name)), JSON.stringify(names));
    check('Phone: no disabled (dead) button on the call sheet', await sheet.locator('button:disabled').count() === 0);
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-dark-call-sheet');
    await sheet.getByRole('button', { name: /^Leave/ }).first().click();
    await sheet.waitFor({ state: 'detached' });
  });

  // Laptop, dark: the call screen (unrecorded).
  await journey('laptop-dark', { video: false, theme: 'dark' }, async (page) => {
    await signIn(page, rosa);
    await startCall(page, general);
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    const panel = await checkDesktopCall(page, 'Laptop, dark');
    await shot(page, 'laptop-dark-call-screen');
    await panel.getByRole('button', { name: 'Leave huddle', exact: true }).click();
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 771,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Chat-polish evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
