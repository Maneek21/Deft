import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const view = process.env.DEFT_FIRST_HOUR_VIEW;
const output = process.env.DEFT_FIRST_HOUR_DIR;
const base = process.env.DEFT_WEB_URL;
if (process.env.GITHUB_ACTIONS !== 'true' || !output || base !== 'http://localhost:4010'
  || !['laptop-light', 'phone-dark'].includes(view)) {
  throw new Error('Run this spec in the first-hour GitHub Actions workflow');
}

const phone = view === 'phone-dark';
const theme = phone ? 'dark' : 'light';
const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
const owner = { name: 'Ines Okafor', email: 'ines.okafor@example.test' };
const teammate = { name: 'Ravi Lund', email: 'ravi.lund@example.test' };
const password = `First-hour-${randomBytes(16).toString('hex')}!`;
const workspace = 'Fernwick Paper Studio';
const space = 'launch-room';
const message = 'We need a short launch checklist. It should cover the announcement, the demo, and the support handoff.';
const title = 'First launch checklist';
const documentText = 'Confirm the demo and send the support handoff.';
const editor = '[contenteditable=true], textarea';
const submit = (page, name) => page.getByRole('button', { name });
const shown = (locator) => locator.filter({ visible: true }).first();
const wait = (locator) => shown(locator).waitFor({ timeout: 10_000 });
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
let video;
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
    ...(record ? { recordVideo: { dir: path.join(output, 'recording'), size: viewport } } : {}),
  });
  await context.route('**/*', (route) => {
    const { origin } = new URL(route.request().url());
    return [base, 'http://localhost:4011'].includes(origin) ? route.continue() : route.abort();
  });
  await context.addInitScript((value) => {
    localStorage.setItem('deft-theme', value);
    // Keep the temporary invitation address out of the pictures and the recording.
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '[data-evidence-hidden] { color: transparent !important; text-shadow: none !important; }';
      document.head.append(style);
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
  page.on('pageerror', (error) => pageErrors.push({ actor, step: running, page: routeName(page), message: clean(error.message) }));
  page.on('console', (entry) => {
    if (entry.type() === 'error') consoleErrors.push({ actor, step: running, page: routeName(page), message: clean(entry.text()) });
  });
  page.on('response', (response) => {
    if (response.status() >= 500) {
      const request = clean(new URL(response.url()).pathname);
      pageErrors.push({ actor, step: running, page: routeName(page), message: `HTTP ${response.status()}`, request });
    }
  });
  return { context, page };
}

async function describe(page) {
  const body = await page.locator('body').innerText({ timeout: 1_000 }).catch(() => '');
  const controls = await page.getByRole('button').or(page.getByRole('link')).filter({ visible: true }).evaluateAll((items) =>
    items.slice(0, 50).map((item) => item.getAttribute('aria-label') || item.textContent.trim() || item.title).filter(Boolean).join(' | '));
  const fields = await page.locator('input, textarea, [contenteditable=true]').filter({ visible: true }).evaluateAll((items) =>
    items.map((item) => [item.tagName, item.getAttribute('aria-label'), item.getAttribute('placeholder')].filter(Boolean).join(' ')).join(' | '));
  return `${routeName(page)} ${clean(body)}\nControls: ${clean(controls)}\nFields: ${clean(fields)}`;
}

async function capture(entry, page, suffix = '') {
  const file = `${entry.name}${suffix}.png`;
  await page.screenshot({ path: path.join(output, file), scale: 'css', timeout: 10_000 });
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
  try {
    await capture(entry, page);
  } catch (error) {
    entry.status = 'fail';
    entry.screenshotError = clean(error.message);
  }
  console.log(`${entry.status.toUpperCase()} ${name}${entry.error ? ` ${entry.error}` : ''}`);
  await save();
}

async function save() {
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    view, theme, viewport, signupFallback, video, checks, pageErrors, consoleErrors,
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

async function makeSpace(page) {
  await go(page, '/chat');
  await wait(page.locator('[contenteditable=true]'));
  if (await shown(exact(page, space)).isVisible()) return;
  await openNavigation(page, /^create space$/i);
  const form = page.getByRole('dialog');
  await shown(form.getByRole('textbox').or(page.getByPlaceholder(/space name|e\.g\. engineering/i))).fill(space);
  const publicOption = control(page, /^public$/i);
  if (await shown(publicOption).isVisible()) await click(publicOption);
  await click(submit(page, /^Create Space$/));
  await wait(page.getByLabel(`Message #${space}`));
  const closeNavigation = submit(page, /^close navigation$/i);
  if (phone && await shown(closeNavigation).isVisible()) await click(closeNavigation);
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  const { context, page } = await makePage(browser, 'owner', true);
  const guest = await makePage(browser, 'teammate');

  await check('01-sign-up', page, async (shot) => {
    await go(page, '/login');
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
      await shot(page, '-email-code');
      signupFallback = true;
      await runCommand('pnpm', ['--filter', '@deft/api', 'exec', 'tsx', 'test/fixtures/seed-first-hour-owner.ts'], {
        env: { ...process.env, DEFT_FIRST_HOUR_PASSWORD: password },
      }).catch(() => { throw new Error('Could not prepare the sign-in fixture'); });
      await signIn(page);
      throw new Error('Sign-up was not covered. The page required email verification and this CI setup has no mail catcher. Sign-in used the prepared account.');
    }
    ownerSignedIn = true;
    return 'The account could proceed from the sign-up form without emailed verification.';
  });

  await check('02-create-workspace', page, async (shot) => {
    if (!ownerSignedIn) await signIn(page);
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
    return 'The new workspace opened on its welcome dashboard and Settings showed the workspace name.';
  });

  await check('03-invite-teammate', page, async (shot) => {
    await go(page, '/settings');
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
    return 'People settings generated an invitation link for the teammate.';
  });

  await check('04-accept-invitation', guest.page, async (shot) => {
    assert.ok(inviteUrl, 'The invitation step did not produce a link');
    await go(guest.page, inviteUrl);
    const name = guest.page.getByLabel(/^(full |your )?name$/i).or(guest.page.getByPlaceholder(/full name|your name/i));
    await shown(name).fill(teammate.name);
    const emailField = shown(email(guest.page));
    if (await emailField.isVisible() && await emailField.isEditable()) await emailField.fill(teammate.email);
    for (const field of await pass(guest.page).all()) await field.fill(password);
    await shot(guest.page, '-form');
    await click(submit(guest.page, `Join ${workspace}`));
    await guest.page.waitForURL((url) => url.href !== inviteUrl && !/invite|login/i.test(url.pathname), { timeout: 10_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await wait(exact(page, teammate.name));
    await shot(page, '-member-listed');
    await wait(guest.page.getByRole('heading'));
    return 'The teammate joined from the invitation, appeared in People settings, and reached the next screen.';
  });

  await check('05-send-first-message', page, async () => {
    await makeSpace(page);
    const composer = shown(page.getByLabel(`Message #${space}`));
    await composer.fill(message);
    const send = submit(page, /^(send|send message)( from composer toolbar)?$/i);
    if (await shown(send).isVisible()) await click(send);
    else await composer.press('Enter');
    const sent = page.locator(':not([contenteditable=true])').and(exact(page, message));
    await wait(sent);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await wait(sent);
    return 'The message remained visible in the room after reloading.';
  });

  await check('06-create-first-document', page, async (shot) => {
    await go(page, '/knowledge');
    await click(control(page, /^(new|create)( (first|wiki))? (page|document)$/i));
    const titleField = page.getByRole('textbox', { name: /title/i }).or(page.getByPlaceholder(/title/i));
    await shown(titleField).fill(title);
    await shown(page.locator(editor)).fill(documentText);
    await shot(page, '-editor');
    await click(submit(page, /^(save|create|publish)( page| document)?$/i));
    const card = control(page, new RegExp(`^${title}`));
    await wait(card);
    await shot(page, '-saved');
    await go(page, '/knowledge');
    await click(card);
    await wait(exact(page, title));
    await wait(exact(page, documentText));
    return 'The new document title and text were still visible after reloading.';
  });

  await check('07-billing-and-plan', page, async (shot) => {
    await go(page, '/settings');
    await wait(page.getByRole('heading', { name: /^settings$/i }).or(control(page, /^overview$/i)));
    const billing = control(page, /billing|^plans?$/i);
    if (!await shown(billing).isVisible()) {
      const search = shown(page.getByPlaceholder(/find a setting/i));
      if (await search.isVisible()) {
        await shot(page, '-settings');
        await search.fill('billing');
        await shot(page, '-billing-search');
        await search.fill('plan');
      }
      if (!await shown(billing).isVisible()) {
        throw new Error('The self-hosted Settings screen did not offer a billing or plan entry. Plan, trial, and price could not be checked.');
      }
    }
    await click(billing);
    await wait(page.getByText(/current plan|subscription|trial|billing|per seat/i));
    return `Screen observation only. The tutorials give no plan, trial or price baseline. ${await describe(page)}`;
  });

  running = 'close';
  const recording = page.video();
  await guest.context.close();
  await context.close();
  await recording.saveAs(path.join(output, `${view}.webm`));
  assert.ok((await stat(path.join(output, `${view}.webm`))).size > 0, 'The video is empty');
  video = `${view}.webm`;
  await rm(path.join(output, 'recording'), { recursive: true, force: true });
} catch (error) {
  checks.push({ name: running, status: 'fail', error: clean(error.message), screenshots: [] });
} finally {
  await browser.close();
  await save();
}
process.exitCode = checks.some((entry) => entry.status === 'fail') ? 1 : 0;
