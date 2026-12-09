import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

// The first hour for a new teammate, with every /api/auth/onboarding answer
// recorded, plus five onboarding requests sent together for one fresh user.
const view = process.env.DEFT_EVIDENCE_VIEW;
const output = process.env.DEFT_EVIDENCE_DIR;
const base = process.env.DEFT_WEB_URL;
const api = 'http://localhost:4011';
if (process.env.GITHUB_ACTIONS !== 'true' || !output || base !== 'http://localhost:4010'
  || !['laptop-light', 'phone-dark'].includes(view)) {
  throw new Error('Run this spec in the onboarding evidence GitHub Actions workflow');
}

const phone = view === 'phone-dark';
const theme = phone ? 'dark' : 'light';
const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
const owner = { name: 'Ines Okafor', email: 'ines.okafor@example.test' };
const teammate = { name: 'Ravi Lund', email: 'ravi.lund@example.test' };
const fresh = { name: 'Mira Solberg', email: 'mira.solberg@example.test' };
const password = `First-load-${randomBytes(16).toString('hex')}!`;
const workspace = 'Fernwick Paper Studio';
const space = 'launch-room';
const message = 'Hello everyone. I joined today and I am reading the launch notes now.';
const submit = (page, name) => page.getByRole('button', { name });
const shown = (locator) => locator.filter({ visible: true }).first();
const wait = (locator, timeout = 10_000) => shown(locator).waitFor({ timeout });
const click = (locator) => shown(locator).click();
const exact = (page, label) => page.getByText(label, { exact: true });
const control = (page, name) => page.getByRole('link', { name })
  .or(page.getByRole('button', { name }));
const email = (page) => page.getByLabel(/email/i).or(page.locator('input[type=email]'))
  .or(page.getByPlaceholder(/email|@/i));
const pass = (page) => page.locator('input[type=password]');
const runCommand = promisify(execFile);
const checks = [];
const pageErrors = [];
const consoleErrors = [];
const onboarding = { owner: [], teammate: [] };
const recordings = [];
let fiveTogether;
let video;
let videoBytes;
let inviteUrl;
let signupFallback = false;
let ownerSignedIn = false;
let running = 'setup';

function clean(value) {
  return String(value ?? '').replaceAll(password, '[hidden]')
    .replace(/https?:\/\/[^\s"'<>]+/g, '[address]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[hidden]')
    .replace(/\s+/g, ' ').slice(0, 550);
}

function routeName(page) {
  const pathname = new URL(page.url(), base).pathname;
  if (pathname.startsWith('/settings/')) return pathname;
  return pathname.split('/').slice(0, 2).join('/') || '/';
}

async function makePage(browser, actor, record = false) {
  const context = await browser.newContext({
    viewport, colorScheme: theme, serviceWorkers: 'block',
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(record ? { recordVideo: { dir: path.join(output, 'recording', actor), size: viewport } } : {}),
  });
  await context.route('**/*', (route) => {
    const { origin } = new URL(route.request().url());
    return [base, api].includes(origin) ? route.continue() : route.abort();
  });
  await context.addInitScript((value) => {
    localStorage.setItem('deft-theme', value);
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      // Keep the temporary invitation address out of the pictures and the recording.
      style.textContent = '[data-evidence-hidden] { color: transparent !important; text-shadow: none !important; }'
        + '#evidence-caption { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647; pointer-events: none;'
        + ' padding: 6px 12px; font: 600 14px/1.35 system-ui, sans-serif; color: #fff; background: rgba(17, 24, 39, 0.86); }'
        + '#evidence-caption:empty, html[data-evidence-shot] #evidence-caption { display: none; }';
      document.head.append(style);
      const caption = document.createElement('div');
      caption.id = 'evidence-caption';
      caption.textContent = sessionStorage.getItem('evidence-caption') ?? '';
      document.body.append(caption);
      const hide = () => {
        for (const element of document.querySelectorAll('input, textarea, a, code, p, span, pre')) {
          const text = element.value ?? element.textContent;
          if (element.children.length === 0 && /https?:\/\/localhost:4010\/[^\s]*inv(?:ite|itation)/i.test(text)) {
            element.setAttribute('data-evidence-hidden', '');
          }
        }
      };
      new MutationObserver(hide).observe(document.body, { childList: true, subtree: true, characterData: true });
      hide();
    });
  }, theme);
  context.setDefaultTimeout(10_000);
  context.setDefaultNavigationTimeout(90_000);
  const page = await context.newPage();
  const startedAt = Date.now();
  page.on('pageerror', (error) => pageErrors.push({ actor, step: running, page: routeName(page), message: clean(error.message) }));
  page.on('console', (entry) => {
    if (entry.type() === 'error') consoleErrors.push({ actor, step: running, page: routeName(page), message: clean(entry.text()) });
  });
  page.on('response', (response) => {
    const { pathname } = new URL(response.url());
    if (pathname === '/api/auth/onboarding') {
      onboarding[actor]?.push({ method: response.request().method(), status: response.status(), step: running, page: routeName(page) });
    }
    if (response.status() >= 500) {
      pageErrors.push({ actor, step: running, page: routeName(page), message: `HTTP ${response.status()}`, request: clean(pathname) });
    }
  });
  page.on('requestfailed', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/auth/onboarding') {
      onboarding[actor]?.push({ method: request.method(), status: 'no answer', step: running, page: routeName(page) });
    }
  });
  if (record) recordings.push({ actor, page, startedAt });
  return { context, page };
}

async function caption(page, text) {
  await page.evaluate((value) => {
    sessionStorage.setItem('evidence-caption', value);
    const element = document.getElementById('evidence-caption');
    if (element) element.textContent = value;
  }, text).catch(() => {});
}

async function describe(page) {
  if (!page) return '';
  const body = await page.locator('body').innerText({ timeout: 1_000 }).catch(() => '');
  return `${routeName(page)} ${clean(body)}`;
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
  const entry = { name, status: 'pass', screenshots: [] };
  checks.push(entry);
  try {
    entry.detail = await run((currentPage, suffix) => capture(entry, currentPage, suffix));
  } catch (error) {
    entry.status = 'fail';
    entry.error = clean(error.message);
    entry.screen = await describe(page);
  }
  if (page) {
    try {
      await capture(entry, page);
    } catch (error) {
      entry.status = 'fail';
      entry.screenshotError = clean(error.message);
    }
  }
  console.log(`${entry.status.toUpperCase()} ${name}${entry.error ? ` ${entry.error}` : ''}`);
  await save();
}

async function save() {
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    view, theme, viewport, signupFallback, video, videoBytes, checks, onboarding, fiveTogether, pageErrors, consoleErrors,
  }, null, 2));
}

async function go(page, pathname) {
  await page.goto(new URL(pathname, base).href, { waitUntil: 'domcontentloaded' });
}

async function signIn(page) {
  await go(page, '/login');
  await shown(email(page)).fill(owner.email);
  await shown(pass(page)).fill(password);
  await click(submit(page, /^sign in$/i));
  await page.waitForURL((url) => url.pathname !== '/login', { timeout: 10_000 });
  ownerSignedIn = true;
}

async function openNavigation(page, name) {
  const link = control(page, name);
  if (!await shown(link).isVisible() && phone) {
    const menu = submit(page, /open (?:the )?(?:sidebar|menu|navigation)|toggle sidebar/i);
    if (await shown(menu).isVisible()) await click(menu);
  }
  await click(link);
}

async function closeNavigation(page) {
  const close = submit(page, /^close navigation$/i);
  if (phone && await shown(close).isVisible()) await click(close);
}

// Open #general when the teammate can see it; otherwise make a public room.
async function openRoom(page) {
  await go(page, '/chat');
  await wait(page.locator('[contenteditable=true]'), 30_000);
  const general = control(page, /^#?\s*general\b/i);
  if (!await shown(general).isVisible() && phone) {
    const menu = submit(page, /open (?:the )?(?:sidebar|menu|navigation)|toggle sidebar/i);
    if (await shown(menu).isVisible()) await click(menu);
  }
  if (await shown(general).isVisible()) {
    await click(general);
    await closeNavigation(page);
    await wait(page.getByLabel('Message #general'));
    return 'general';
  }
  await openNavigation(page, /^create space$/i);
  const form = page.getByRole('dialog');
  await shown(form.getByRole('textbox').or(page.getByPlaceholder(/space name|e\.g\. engineering/i))).fill(space);
  const publicOption = control(page, /^public$/i);
  if (await shown(publicOption).isVisible()) await click(publicOption);
  await click(submit(page, /^Create Space$/));
  await wait(page.getByLabel(`Message #${space}`));
  await closeNavigation(page);
  return space;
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
  return { status: response.status, json };
}

async function settleOnboarding(actor) {
  // Wait for the first onboarding answer, then for the page to stop sending more.
  const deadline = Date.now() + 20_000;
  while (onboarding[actor].length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
  let seen = -1;
  while (seen !== onboarding[actor].length && Date.now() < deadline + 10_000) {
    seen = onboarding[actor].length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch();
let guest;
let ownerCutSeconds;
try {
  const { context, page } = await makePage(browser, 'owner', true);

  await check('01-sign-up', page, async (shot) => {
    await go(page, '/login');
    await caption(page, `1. Ines signs up and names the workspace (${view})`);
    await click(control(page, /sign up|create (an )?account|get started/i));
    await shown(email(page)).fill(owner.email);
    await shown(page.getByLabel(/^(full |your )?name$/i).or(page.getByPlaceholder(/full name|your name/i))).fill(owner.name);
    await shown(pass(page)).fill(password);
    for (const field of (await pass(page).all()).slice(1)) await field.fill(password);
    const workspaceField = page.getByLabel(/workspace name|organization name/i)
      .or(page.getByPlaceholder(/your team or company/i));
    await shown(workspaceField).fill(workspace);
    await shot(page, '-form');
    await click(submit(page, /sign up|create (an )?account|create workspace|get started|^continue$/i));
    const verification = page.getByText(/check your (email|inbox)|enter (the |your )?(verification )?code|code we sent/i);
    await Promise.race([
      wait(verification),
      page.waitForURL((url) => !/\/(login|register|signup|sign-up)\/?$/.test(url.pathname), { timeout: 10_000 }),
    ]);
    if (await shown(verification).isVisible() || /verify/.test(routeName(page))) {
      signupFallback = true;
      await runCommand('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/seed-first-hour-owner.ts'], {
        env: { ...process.env, DEFT_FIRST_HOUR_PASSWORD: password },
      }).catch(() => { throw new Error('Could not prepare the sign-in fixture'); });
      await signIn(page);
      throw new Error('Sign-up needed emailed verification, which this CI setup cannot read. Sign-in used the prepared account.');
    }
    ownerSignedIn = true;
    return 'The account could proceed from the sign-up form.';
  });

  await check('02-create-workspace', page, async (shot) => {
    if (!ownerSignedIn) await signIn(page);
    await caption(page, '2. The new workspace opens');
    const workspaceField = page.getByLabel(/workspace name|organization name/i)
      .or(page.getByPlaceholder(/workspace name|organization name/i));
    if (await shown(workspaceField).isVisible()) {
      await shown(workspaceField).fill(workspace);
      await click(submit(page, /create workspace|finish setup|^continue$/i));
    }
    if (routeName(page) === '/setup-ai') {
      const skip = control(page, /^skip for now$/i);
      await wait(skip);
      await shot(page, '-optional-ai-setup');
      await click(skip);
      await page.waitForURL((url) => url.pathname !== '/setup-ai', { timeout: 10_000 });
    }
    await wait(exact(page, 'Welcome to your new workspace').or(page.getByText(/^Welcome to your new workspace/i)));
    await shot(page, '-welcome');
    await go(page, '/settings');
    await wait(exact(page, workspace));
    return 'The workspace opened on its welcome dashboard and Settings showed its name.';
  });

  await check('03-invite-teammate', page, async (shot) => {
    await go(page, '/settings');
    await caption(page, '3. Ines invites Ravi from People settings');
    await openNavigation(page, /^(people|members)\b/i);
    await page.waitForURL((url) => url.pathname === '/settings/members', { timeout: 10_000 });
    await page.getByRole('heading', { name: /^people$/i }).waitFor();
    await wait(page.getByPlaceholder(/search people/i));
    await shot(page, '-people');
    await click(submit(page, /^invite( teammate| member| people)?$/i));
    await shown(email(page)).fill(teammate.email);
    await shot(page, '-form');
    await click(submit(page, /^generate( link| invite)?$/i));
    const handle = await page.waitForFunction(() => {
      const text = [document.body.innerText, ...[...document.querySelectorAll('input, textarea, a')].map((el) => el.value ?? el.href)].join(' ');
      return /https?:\/\/localhost:4010\/[^\s"'<>]*(?:invite|invitation)[^\s"'<>]+/i.exec(text)?.[0];
    }, null, { timeout: 10_000 });
    inviteUrl = await handle.jsonValue();
    assert.equal(new URL(inviteUrl).origin, base, 'The invitation should stay on the test host');
    await page.waitForTimeout(1_000);
    return 'People settings made an invitation link for the teammate.';
  });

  ownerCutSeconds = (Date.now() - recordings[0].startedAt) / 1000;
  guest = await makePage(browser, 'teammate', true);

  await check('04-teammate-accepts-and-lands', guest.page, async (shot) => {
    assert.ok(inviteUrl, 'The invitation step did not produce a link');
    await go(guest.page, inviteUrl);
    await caption(guest.page, '4. Ravi opens the invitation, joins, and lands in the app');
    const name = guest.page.getByLabel(/^(full |your )?name$/i).or(guest.page.getByPlaceholder(/full name|your name/i));
    await shown(name).fill(teammate.name);
    const emailField = shown(email(guest.page));
    if (await emailField.isVisible() && await emailField.isEditable()) await emailField.fill(teammate.email);
    for (const field of await pass(guest.page).all()) await field.fill(password);
    await shot(guest.page, '-form');
    await click(submit(guest.page, `Join ${workspace}`));
    await guest.page.waitForURL((url) => url.href !== inviteUrl && !/invite|login/i.test(url.pathname), { timeout: 15_000 });
    await wait(guest.page.getByRole('heading'), 30_000);
    await settleOnboarding('teammate');
    await shot(guest.page, '-landed');
    return `Ravi joined and landed on ${routeName(guest.page)}.`;
  });

  await check('05-teammate-welcome-and-first-message', guest.page, async (shot) => {
    // A new teammate lands on /welcome, and the app sends them back there until
    // the walkthrough is finished. Its last step posts the hello in #general.
    const step = async (label, button) => {
      await caption(guest.page, `5. Ravi's welcome walkthrough: ${label}`);
      await guest.page.waitForTimeout(800);
      await click(submit(guest.page, button));
    };
    if (routeName(guest.page) !== '/welcome') await go(guest.page, '/welcome');
    await step('start', /^let's go/i);
    await wait(guest.page.getByRole('heading', { name: /^make it yours$/i }));
    await step('profile', /^save and continue/i);
    await wait(guest.page.getByRole('heading', { name: /^how deft is laid out$/i }));
    await step('layout', /^continue/i);
    await wait(guest.page.getByRole('heading', { name: /^meet defty$/i }));
    await step('Defty', /^got it/i);
    await wait(guest.page.getByRole('heading', { name: /^say hello in #general$/i }));
    await caption(guest.page, '5. Ravi posts a first message in #general and finishes the walkthrough');
    await shown(guest.page.getByPlaceholder(/excited to be here/i)).fill(message);
    await shot(guest.page, '-hello');
    await click(submit(guest.page, /^post and finish/i));
    await guest.page.waitForURL((url) => url.pathname === '/dashboard', { timeout: 60_000, waitUntil: 'commit' });
    await guest.page.waitForLoadState('domcontentloaded', { timeout: 60_000 });
    await settleOnboarding('teammate');
    await shot(guest.page, '-dashboard');
    const room = await openRoom(guest.page);
    await caption(guest.page, `5. Ravi's first message is in #${room}, also after a reload`);
    const sent = guest.page.locator(':not([contenteditable=true])').and(exact(guest.page, message));
    await wait(sent, 30_000);
    await guest.page.reload({ waitUntil: 'domcontentloaded' });
    await wait(sent, 30_000);
    await guest.page.waitForTimeout(1_500);
    return `Ravi finished the welcome walkthrough; the hello stayed in #${room} after a reload.`;
  });

  await check('06-teammate-onboarding-answers', guest.page, async () => {
    const answers = onboarding.teammate;
    await caption(guest.page, `6. Every onboarding answer for Ravi: ${answers.map((a) => `${a.method} ${a.status}`).join(', ') || 'none'}`);
    await guest.page.waitForTimeout(2_000);
    assert.ok(answers.length > 0, 'The teammate page sent no onboarding request');
    const bad = answers.filter((answer) => answer.status !== 200);
    assert.equal(bad.length, 0, `Onboarding answers other than 200: ${JSON.stringify(bad)}`);
    const counts = answers.reduce((all, answer) => ({ ...all, [answer.method]: (all[answer.method] ?? 0) + 1 }), {});
    return `${answers.length} onboarding answers for the teammate (${Object.entries(counts).map(([method, count]) => `${count} ${method}`).join(', ')}), all 200, none 503.`;
  });

  await check('07-five-requests-together', null, async () => {
    const ownerToken = await page.evaluate(() => localStorage.getItem('deft-access-token'));
    assert.ok(ownerToken, 'The owner page has no session');
    const invite = await callApi('POST', '/api/members/invite', ownerToken, { email: fresh.email, role: 'member' });
    assert.equal(invite.status, 201, `Invite answered ${invite.status}`);
    const token = decodeURIComponent(new URL(invite.json.invite_url).hash.replace(/^#token=/, ''));
    const accepted = await callApi('POST', '/api/invites/accept', '', { token, name: fresh.name, password });
    assert.equal(accepted.status, 200, `Accept answered ${accepted.status}`);
    const freshToken = accepted.json.accessToken;
    assert.ok(freshToken, 'The accepted invitation gave no session');
    // Nothing has asked for this user's onboarding state yet. Send five at once.
    const plan = [
      ['GET'], ['PATCH', { profile_set: true }], ['GET'], ['PATCH', { agent_tried: true }], ['GET'],
    ];
    const answers = await Promise.all(plan.map(([method, body]) => callApi(method, '/api/auth/onboarding', freshToken, body)));
    const after = await callApi('GET', '/api/auth/onboarding', freshToken);
    fiveTogether = {
      user: fresh.name,
      sent: plan.map(([method, body]) => (body ? `${method} ${JSON.stringify(body)}` : method)),
      statuses: answers.map((answer) => answer.status),
      rowIds: [...new Set(answers.map((answer) => answer.json?.id).filter(Boolean))].length,
      sameRowAsLaterRead: answers.every((answer) => answer.json?.id === after.json?.id),
      laterRead: { status: after.status, profile_set: after.json?.profile_set, agent_tried: after.json?.agent_tried },
    };
    assert.deepEqual(fiveTogether.statuses, [200, 200, 200, 200, 200], `Statuses: ${fiveTogether.statuses.join(', ')}`);
    assert.equal(fiveTogether.rowIds, 1, 'The five answers named more than one row');
    assert.ok(fiveTogether.sameRowAsLaterRead, 'A later read named a different row');
    assert.equal(after.json?.profile_set, true, 'profile_set was not kept');
    assert.equal(after.json?.agent_tried, true, 'agent_tried was not kept');
    return `Five onboarding requests sent together for a fresh user: ${fiveTogether.statuses.join(', ')}; one row; both flags kept.`;
  });

  running = 'close';
  await guest.context.close();
  await context.close();
  const [ownerRaw, teammateRaw] = await Promise.all(recordings.map(({ page: recorded }) => recorded.video().path()));
  const target = path.join(output, `${view}.webm`);
  const encode = (crf) => runCommand('ffmpeg', [
    '-y', '-loglevel', 'error', '-i', ownerRaw, '-i', teammateRaw, '-filter_complex',
    `[0:v]trim=0:${ownerCutSeconds.toFixed(2)},setpts=PTS-STARTPTS,fps=25[a];[1:v]setpts=PTS-STARTPTS,fps=25[b];[a][b]concat=n=2:v=1:a=0[v]`,
    '-map', '[v]', '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(crf), '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', target,
  ], { maxBuffer: 16 * 1024 * 1024 });
  await encode(40);
  videoBytes = (await stat(target)).size;
  if (videoBytes >= 15 * 1024 * 1024) {
    await encode(50);
    videoBytes = (await stat(target)).size;
  }
  assert.ok(videoBytes > 0 && videoBytes < 15 * 1024 * 1024, `The video is ${videoBytes} bytes`);
  video = `${view}.webm`;
  await rm(path.join(output, 'recording'), { recursive: true, force: true });
} catch (error) {
  console.log(`FAIL ${running} ${clean(error.message)}`);
  checks.push({ name: running, status: 'fail', error: clean(error.message), screenshots: [] });
} finally {
  await browser.close();
  await save();
}
process.exitCode = checks.some((entry) => entry.status === 'fail') ? 1 : 0;
