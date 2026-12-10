import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

// The status box's emoji field and the sidebar layout, at laptop and phone size.
// DEFT_EVIDENCE_BUILD=before runs the same steps against the sidebar from
// before the fix; its checks are recorded as observations, not pass/fail.
const view = process.env.DEFT_EVIDENCE_VIEW;
const build = process.env.DEFT_EVIDENCE_BUILD;
const output = process.env.DEFT_EVIDENCE_DIR;
const base = process.env.DEFT_WEB_URL;
const api = 'http://localhost:4011';
if (process.env.GITHUB_ACTIONS !== 'true' || !output || base !== 'http://localhost:4010'
  || !['laptop-light', 'phone-dark'].includes(view) || !['fix', 'before'].includes(build)) {
  throw new Error('Run this spec in the status emoji and phone menu evidence GitHub Actions workflow');
}

const before = build === 'before';
const phone = view === 'phone-dark';
const theme = phone ? 'dark' : 'light';
const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
const owner = { name: 'Ines Okafor', email: 'ines.okafor@example.test' };
const password = `Menu-check-${randomBytes(16).toString('hex')}!`;
const workspace = 'Fernwick Paper Studio';
const rooms = ['design-reviews', 'launch-room', 'print-shop', 'support', 'research', 'marketing', 'operations',
  'finance', 'hiring', 'events', 'partners', 'product', 'writing', 'random'];
const people = ['Ravi Lund', 'Mira Solberg', 'Tomas Reyes', 'Ada Brennan', 'Kofi Mensah', 'Lena Varga',
  'Noor Haddad', 'Sami Koskinen', 'Yuki Arai'];
const shown = (locator) => locator.filter({ visible: true }).first();
const runCommand = promisify(execFile);
const checks = [];
const pageErrors = [];
const consoleErrors = [];
let video;
let videoBytes;
let running = 'setup';

function clean(value) {
  return String(value ?? '').replaceAll(password, '[hidden]')
    .replace(/https?:\/\/[^\s"'<>]+/g, '[address]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[hidden]')
    .replace(/\s+/g, ' ').slice(0, 550);
}

function routeName(page) {
  const pathname = new URL(page.url(), base).pathname;
  return pathname.split('/').slice(0, 2).join('/') || '/';
}

async function callApi(method, pathname, token, body) {
  const response = await fetch(new URL(pathname, api), {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', origin: base },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (response.status >= 300) throw new Error(`${method} ${pathname} answered ${response.status}: ${clean(text)}`);
  return json;
}

// A workspace with enough rooms and direct messages to fill the phone menu.
async function seed() {
  const signedUp = await callApi('POST', '/api/auth/signup', '', { name: owner.name, email: owner.email, password, org_name: workspace });
  const token = signedUp?.accessToken;
  assert.ok(token, 'Sign-up gave no session');
  for (const name of rooms) await callApi('POST', '/api/spaces', token, { name, type: 'public' });
  for (const name of people) {
    const address = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.test`;
    const invite = await callApi('POST', '/api/members/invite', token, { email: address, role: 'member' });
    const inviteToken = decodeURIComponent(new URL(invite.invite_url).hash.replace(/^#token=/, ''));
    const joined = await callApi('POST', '/api/invites/accept', '', { token: inviteToken, name, password });
    await callApi('POST', '/api/spaces', token, { name, type: 'dm', user_ids: [joined.user.id] });
  }
}

async function makePage(browser, record) {
  const context = await browser.newContext({
    viewport, colorScheme: theme, serviceWorkers: 'block',
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(record ? { recordVideo: { dir: path.join(output, 'recording'), size: viewport } } : {}),
  });
  await context.route('**/*', (route) => {
    const { origin } = new URL(route.request().url());
    return [base, api].includes(origin) ? route.continue() : route.abort();
  });
  await context.addInitScript((value) => {
    localStorage.setItem('deft-theme', value);
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '#evidence-caption { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647; pointer-events: none;'
        + ' padding: 6px 12px; font: 600 14px/1.35 system-ui, sans-serif; color: #fff; background: rgba(17, 24, 39, 0.86); }'
        + '#evidence-caption:empty, html[data-evidence-shot] #evidence-caption { display: none; }';
      document.head.append(style);
      const caption = document.createElement('div');
      caption.id = 'evidence-caption';
      caption.textContent = sessionStorage.getItem('evidence-caption') ?? '';
      document.body.append(caption);
    });
  }, theme);
  context.setDefaultTimeout(10_000);
  context.setDefaultNavigationTimeout(90_000);
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push({ step: running, page: routeName(page), message: clean(error.message) }));
  page.on('console', (entry) => {
    if (entry.type() === 'error') consoleErrors.push({ step: running, page: routeName(page), message: clean(entry.text()) });
  });
  page.on('response', (response) => {
    if (response.status() >= 500) {
      pageErrors.push({ step: running, page: routeName(page), message: `HTTP ${response.status()}`, request: clean(new URL(response.url()).pathname) });
    }
  });
  return { context, page };
}

async function caption(page, text) {
  await page.evaluate((value) => {
    sessionStorage.setItem('evidence-caption', value);
    const element = document.getElementById('evidence-caption');
    if (element) element.textContent = value;
  }, text).catch(() => {});
}

async function capture(entry, page, suffix = '') {
  const file = `${entry.name}${suffix}.png`;
  await page.evaluate(() => document.documentElement.setAttribute('data-evidence-shot', '')).catch(() => {});
  try {
    await page.screenshot({ path: path.join(output, file), scale: 'css', timeout: 10_000 });
  } finally {
    await page.evaluate(() => document.documentElement.removeAttribute('data-evidence-shot')).catch(() => {});
  }
  entry.screenshots.push(file);
}

async function check(name, page, run) {
  running = name;
  const entry = { name, status: before ? 'observed' : 'pass', screenshots: [] };
  checks.push(entry);
  try {
    const result = await run((suffix) => capture(entry, page, suffix));
    entry.detail = result.detail;
    entry.measured = result.measured;
    if (result.failures.length > 0) {
      entry.status = before ? 'observed' : 'fail';
      entry.notMet = result.failures;
    }
  } catch (error) {
    entry.status = 'fail';
    entry.error = clean(error.message);
    entry.screen = clean(await page.locator('body').innerText({ timeout: 1_000 }).catch(() => ''));
  }
  try {
    await capture(entry, page);
  } catch (error) {
    entry.status = 'fail';
    entry.screenshotError = clean(error.message);
  }
  console.log(`${entry.status.toUpperCase()} ${name}${entry.notMet ? ` not met: ${entry.notMet.join('; ')}` : ''}${entry.error ? ` ${entry.error}` : ''}`);
  await save();
}

async function save() {
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    view, build, theme, viewport, video, videoBytes, checks, pageErrors, consoleErrors,
  }, null, 2));
}

async function go(page, pathname) {
  await page.goto(new URL(pathname, base).href, { waitUntil: 'domcontentloaded' });
  // Let next dev finish loading the page's scripts before anything is clicked.
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
}

async function openMenu(page) {
  if (!phone) return;
  const close = page.getByRole('button', { name: /^close navigation$/i });
  if (await shown(close).isVisible()) return;
  await shown(page.getByRole('button', { name: /^open navigation$/i })).click();
  await shown(close).waitFor();
  await page.waitForTimeout(600);
}

// Where the sidebar's parts sit. The main block is the scrolling box that holds
// the Notifications link; the list (rooms and DMs) is the box after it.
async function measure(page) {
  return page.evaluate(() => {
    const visible = (element) => {
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), left: Math.round(rect.left), height: Math.round(rect.height) };
    };
    const notifications = [...document.querySelectorAll('a[href="/inbox"]')].find((link) => visible(link) && /notifications/i.test(link.textContent ?? ''));
    let main = notifications?.parentElement ?? null;
    while (main && !getComputedStyle(main).overflowY.match(/auto|scroll/)) main = main.parentElement;
    const shell = main?.parentElement ?? null;
    // The Settings row: the link itself, or (on master since 165) the bordered
    // block that holds it. The box measured is the whole row, divider included.
    const settings = shell ? [...shell.children].find((child) => child.matches('a[href="/settings"]') || child.querySelector(':scope > a[href="/settings"]')) : null;
    const list = main?.nextElementSibling && main.nextElementSibling !== settings ? main.nextElementSibling : null;
    const profile = settings?.nextElementSibling ?? null;
    const navItems = main ? [...main.querySelectorAll('a, button')].filter(visible) : [];
    const lastItem = navItems.at(-1);
    const dmHeading = list ? [...list.querySelectorAll('*')].find((element) => element.children.length === 0 && /^direct messages$/i.test(element.textContent?.trim() ?? '')) : null;
    // The lowest list row that shows on screen, clipped to the list's box.
    let rowsReach = null;
    if (list && settings) {
      const listRect = list.getBoundingClientRect();
      const rows = [...list.querySelectorAll('a')].filter(visible)
        .map((row) => row.getBoundingClientRect())
        .filter((rect) => rect.bottom > listRect.top && rect.top < listRect.bottom);
      const lowest = Math.max(...rows.map((rect) => Math.min(rect.bottom, listRect.bottom)));
      rowsReach = { lowestRowBottom: Math.round(lowest), gapToSettings: Math.round(settings.getBoundingClientRect().top - lowest), rowsOnScreen: rows.length };
    }
    return {
      viewportHeight: window.innerHeight,
      found: { notifications: Boolean(notifications), main: Boolean(main), list: Boolean(list), settings: Boolean(settings), profile: Boolean(profile) },
      navLabels: navItems.map((item) => (item.getAttribute('aria-label') || item.textContent || '').trim()).filter(Boolean),
      navTops: navItems.map((item) => Math.round(item.getBoundingClientRect().top)),
      notifications: box(notifications),
      lastNavItem: lastItem ? { label: (lastItem.textContent ?? '').trim().slice(0, 40), ...box(lastItem) } : null,
      main: main ? { ...box(main), scrollHeight: main.scrollHeight, clientHeight: main.clientHeight } : null,
      list: list ? { ...box(list), scrollHeight: list.scrollHeight, clientHeight: list.clientHeight, rows: [...list.querySelectorAll('a')].filter(visible).length } : null,
      dmHeading: box(dmHeading),
      settings: box(settings),
      profile: box(profile),
      rowsReach,
    };
  });
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch();
let recorded;
try {
  running = 'seed';
  await seed();
  console.log(`seeded ${rooms.length} rooms and ${people.length} direct messages`);
  const { context, page } = await makePage(browser, !before);
  recorded = page;

  running = 'sign-in';
  await go(page, '/login');
  await caption(page, `Ines signs in to a workspace with 14 rooms and 9 direct messages (${view})`);
  // Under next dev the login page can still be loading its scripts; a click then
  // submits the plain form and reloads /login. Wait for the page to settle, and
  // try again if the address has not changed.
  for (let attempt = 1; ; attempt += 1) {
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(1_000);
    await shown(page.getByLabel(/email/i).or(page.locator('input[type=email]'))).fill(owner.email);
    await shown(page.locator('input[type=password]')).fill(password);
    await shown(page.getByRole('button', { name: /^sign in$/i })).click();
    const left = await page.waitForURL((url) => url.pathname !== '/login', { timeout: 60_000, waitUntil: 'commit' })
      .then(() => true, () => false);
    if (left) break;
    console.log(`sign-in attempt ${attempt} stayed on /login`);
    if (attempt === 4) throw new Error('Sign-in stayed on /login after 4 attempts');
  }
  await page.waitForLoadState('domcontentloaded', { timeout: 120_000 });
  console.log(`signed in, now on ${routeName(page)}`);
  if (routeName(page) === '/setup-ai') {
    await shown(page.getByRole('link', { name: /^skip for now$/i }).or(page.getByRole('button', { name: /^skip for now$/i }))).click();
    await page.waitForURL((url) => url.pathname !== '/setup-ai', { timeout: 10_000 });
  }

  // This CI workspace has no AI provider key, so a notice sits over the bottom
  // of the screen. Close it (for this tab) so the sidebar's bottom rows show.
  await go(page, '/dashboard');
  await caption(page, 'Close the "AI features are off" notice so the bottom of the sidebar is visible');
  const notice = page.locator('#deft-bottom-notices').getByRole('button', { name: /^dismiss$/i });
  await shown(notice).waitFor({ timeout: 15_000 }).catch(() => {});
  if (await shown(notice).isVisible()) {
    await page.waitForTimeout(800);
    await shown(notice).click();
    console.log('closed the AI notice');
  }

  await check('01-status-box-emoji-field', page, async (shot) => {
    await go(page, '/dashboard');
    await caption(page, '1. Set your status: the emoji field shows an emoji, not escape characters');
    await openMenu(page);
    await shown(page.getByRole('button', { name: new RegExp(`^${owner.name}`) })).click();
    const dialogTitle = page.getByText('Set your status', { exact: true });
    await shown(dialogTitle).waitFor();
    const field = page.getByPlaceholder("What's your status?").locator('xpath=preceding-sibling::input[1]');
    await shown(field).waitFor();
    const placeholder = await shown(field).getAttribute('placeholder');
    const modalText = await shown(dialogTitle).locator('xpath=..').innerText();
    await page.waitForTimeout(1_200);
    await shot('-open');
    const measured = { placeholder, placeholderCodePoints: [...(placeholder ?? '')].map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase()}`), modalText: clean(modalText) };
    const failures = [];
    if (placeholder !== '\u{1F600}') failures.push(`placeholder is ${JSON.stringify(placeholder)}`);
    if (/\\u/.test(placeholder ?? '') || /\\u/.test(modalText)) failures.push('escape characters shown');
    await caption(page, `1. Emoji field placeholder: ${placeholder} (${measured.placeholderCodePoints.join(' ')})`);
    await page.waitForTimeout(1_500);
    await page.keyboard.press('Escape');
    const cancel = page.getByRole('button', { name: /^cancel$/i });
    if (await shown(dialogTitle).isVisible() && await shown(cancel).isVisible()) await shown(cancel).click();
    return { measured, failures, detail: `Placeholder ${JSON.stringify(placeholder)} (${measured.placeholderCodePoints.join(' ')}).` };
  });

  if (phone) {
    await check('02-phone-menu-on-chat', page, async (shot) => {
      await go(page, '/chat');
      await page.locator('[contenteditable=true]').first().waitFor({ timeout: 30_000 });
      await caption(page, '2. Phone menu on /chat: no gap under Notifications; the DM list runs down to Settings');
      await openMenu(page);
      await page.waitForTimeout(800);
      const measured = await measure(page);
      await shot('-top');
      const failures = [];
      const gap = measured.list && measured.lastNavItem ? measured.list.top - measured.lastNavItem.bottom : null;
      measured.gapUnderLastNavItem = gap;
      if (!measured.found.list) failures.push('no room and DM list found');
      if (gap === null || gap > 16) failures.push(`gap under ${measured.lastNavItem?.label ?? 'the main block'} is ${gap}px`);
      if (!measured.list || !measured.settings || Math.abs(measured.list.bottom - measured.settings.top) > 2) failures.push('the list does not end at the Settings row');
      if (!measured.rowsReach || measured.rowsReach.gapToSettings > 24) failures.push(`the list rows stop ${measured.rowsReach?.gapToSettings}px above Settings`);
      if (!measured.list || measured.list.scrollHeight <= measured.list.clientHeight) failures.push('the list is not full enough to test');
      await page.evaluate(() => {
        const list = [...document.querySelectorAll('a[href="/inbox"]')][0]?.closest('[class*="overflow-y-auto"]')?.nextElementSibling;
        if (list) list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
      });
      await page.waitForTimeout(1_500);
      await shot('-scrolled');
      await caption(page, `2. Gap under ${measured.lastNavItem?.label}: ${gap}px; list rows reach ${measured.rowsReach?.gapToSettings}px above Settings; ${measured.rowsReach?.rowsOnScreen} rows on screen`);
      await page.waitForTimeout(2_000);
      return { measured, failures, detail: `Gap under the last menu item (${measured.lastNavItem?.label}): ${gap}px. List box ${measured.list?.top}–${measured.list?.bottom}px, Settings row at ${measured.settings?.top}px; ${measured.rowsReach?.rowsOnScreen} of ${measured.list?.rows} list rows on screen, lowest ends ${measured.rowsReach?.gapToSettings}px above Settings.` };
    });

    await check('03-phone-menu-on-dashboard', page, async (shot) => {
      await shown(page.getByRole('button', { name: /^close navigation$/i })).click().catch(() => {});
      await go(page, '/dashboard');
      await caption(page, '3. Phone menu on /dashboard: Settings and the profile row sit at the bottom');
      await openMenu(page);
      await page.waitForTimeout(800);
      const measured = await measure(page);
      const failures = [];
      if (!measured.profile || Math.abs(measured.profile.bottom - measured.viewportHeight) > 2) failures.push(`profile row ends at ${measured.profile?.bottom}px, screen height ${measured.viewportHeight}px`);
      if (!measured.settings || !measured.profile || measured.profile.top - measured.settings.bottom > 10) failures.push('Settings is not directly above the profile row');
      if (measured.found.list) failures.push('a list showed on /dashboard');
      await caption(page, `3. Settings at ${measured.settings?.top}px, profile row ${measured.profile?.top}–${measured.profile?.bottom}px of ${measured.viewportHeight}px`);
      await page.waitForTimeout(2_000);
      return { measured, failures, detail: `Settings row ${measured.settings?.top}–${measured.settings?.bottom}px; profile row ${measured.profile?.top}–${measured.profile?.bottom}px; screen ${measured.viewportHeight}px.` };
    });
  } else {
    await check('04-desktop-sidebar-on-chat', page, async () => {
      await go(page, '/chat');
      await page.locator('[contenteditable=true]').first().waitFor({ timeout: 30_000 });
      await caption(page, '4. Laptop sidebar on /chat: every menu item shows, then rooms and DMs, then Settings and the profile row');
      await page.waitForTimeout(1_000);
      const measured = await measure(page);
      const failures = [];
      if (!measured.found.list) failures.push('no room and DM list found');
      if (!measured.main || measured.main.scrollHeight > measured.main.clientHeight + 1) failures.push('the main block is cut off and scrolls');
      if (!measured.profile || Math.abs(measured.profile.bottom - measured.viewportHeight) > 2) failures.push('the profile row is not at the bottom');
      if (!measured.settings || !measured.profile || measured.profile.top - measured.settings.bottom > 10) failures.push('Settings is not directly above the profile row');
      await caption(page, `4. Menu items: ${measured.navLabels.length}, none cut off; list ${measured.list?.top}–${measured.list?.bottom}px; Settings at ${measured.settings?.top}px`);
      await page.waitForTimeout(2_000);
      return { measured, failures, detail: `${measured.navLabels.length} menu items (${measured.navLabels.join(', ')}), main block not scrolling: ${measured.main ? measured.main.scrollHeight <= measured.main.clientHeight + 1 : 'n/a'}; list ${measured.list?.top}–${measured.list?.bottom}px; Settings ${measured.settings?.top}px; profile ${measured.profile?.top}–${measured.profile?.bottom}px.` };
    });
  }

  running = 'close';
  await context.close();
  if (!before) {
    const raw = await recorded.video().path();
    const target = path.join(output, `${view}.webm`);
    const encode = (crf) => runCommand('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-vf', 'fps=25',
      '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(crf), '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', target]);
    await encode(40);
    videoBytes = (await stat(target)).size;
    if (videoBytes >= 15 * 1024 * 1024) {
      await encode(50);
      videoBytes = (await stat(target)).size;
    }
    assert.ok(videoBytes > 0 && videoBytes < 15 * 1024 * 1024, `The video is ${videoBytes} bytes`);
    video = `${view}.webm`;
    await rm(path.join(output, 'recording'), { recursive: true, force: true });
  }
} catch (error) {
  console.log(`FAIL ${running} ${clean(error.message)}`);
  const failed = { name: running, status: 'fail', error: clean(error.message), screenshots: [] };
  checks.push(failed);
  if (recorded) {
    failed.screen = clean(await recorded.locator('body').innerText({ timeout: 1_000 }).catch(() => ''));
    await capture(failed, recorded, '-failure').catch(() => {});
  }
} finally {
  await browser.close();
  await save();
}
process.exitCode = checks.some((entry) => entry.status === 'fail') ? 1 : 0;
