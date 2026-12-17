import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { checkThemeFirstPaint } from './theme-first-paint-check.mjs';
import { reportSignInFailure, signInError, waitForHydration } from './lib/browser-sign-in.mjs';

const webUrl = (process.env.DEFT_WEB_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const email = process.env.DEFT_TEST_EMAIL || 'diego@testers-tomatoes.com';
const password = process.env.DEFT_TEST_PASSWORD || 'tomato123';
const approvalMarker = process.env.DEFT_APPROVAL_SMOKE_MARKER;
const runMarker = process.env.GITHUB_RUN_ID || String(Date.now());
const chatMarker = `CI browser chat ${runMarker}`;
const taskMarker = `CI browser task ${runMarker}`;

if (!approvalMarker) throw new Error('DEFT_APPROVAL_SMOKE_MARKER is required');

const results = [];
const record = (name, detail = '') => {
  results.push({ name, detail });
  console.log(`[PASS] ${name}${detail ? ` - ${detail}` : ''}`);
};

async function settle(page, path) {
  await page.goto(`${webUrl}${path}`, { waitUntil: 'domcontentloaded' });
  await page.locator('main').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(350);
}

/**
 * An outside MCP client on another origin opens /oauth/authorize in a pop-up;
 * its callback page must still reach window.opener. Signed in, and signed
 * out with a reload of the sign-in page the pop-up is sent to.
 */
async function checkOAuthPopupOpener(browser, signedInContext) {
  const { createServer } = await import('node:http');
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    response.writeHead(pathname === '/opener' || pathname === '/callback' ? 200 : 404, { 'content-type': 'text/html' });
    response.end(pathname === '/opener'
      ? '<!doctype html><script>window.got=[];addEventListener("message",e=>window.got.push(String(e.data)))</script>'
      : '<!doctype html><script>if(window.opener)window.opener.postMessage("code:"+new URLSearchParams(location.search).get("code"),"*")</script>');
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  const outside = `http://localhost:${server.address().port}`;
  const query = new URLSearchParams({
    response_type: 'code', client_id: 'smoke', redirect_uri: `${outside}/callback`,
    state: 's', code_challenge: 'c', code_challenge_method: 'S256',
  });
  try {
    for (const signedIn of [true, false]) {
      const context = signedIn ? signedInContext : await browser.newContext();
      try {
        const opener = await context.newPage();
        await opener.goto(`${outside}/opener`);
        const [popup] = await Promise.all([
          context.waitForEvent('page'),
          opener.evaluate((target) => { window.open(target, 'oauth', 'width=600,height=700'); }, `${webUrl}/oauth/authorize?${query}`),
        ]);
        await popup.waitForLoadState('domcontentloaded');
        if (!signedIn) {
          await popup.waitForURL((url) => url.pathname === '/login', { timeout: 15_000 });
          await popup.reload({ waitUntil: 'domcontentloaded' });
        }
        await popup.evaluate((target) => { window.location.href = target; }, `${outside}/callback?code=smoke`);
        await opener.waitForFunction(() => window.got.includes('code:smoke'), null, { timeout: 15_000 }).catch(() => {
          throw new Error(`OAuth pop-up lost its opener (${signedIn ? 'signed in' : 'signed out, sign-in page reloaded'})`);
        });
        await popup.close();
        await opener.close();
      } finally {
        if (!signedIn) await context.close();
      }
    }
    // Without a saved /oauth/authorize request the marker is dropped by a
    // full load, so ordinary sign-in keeps COOP.
    const direct = await browser.newContext();
    try {
      let page = await direct.newPage();
      // A navigation request for the unmarked page (a new document), not a URL rewrite.
      const navigatedTo = (pathname) => page.waitForResponse((response) => {
        const url = new URL(response.url());
        return response.request().isNavigationRequest() && url.pathname === pathname && !url.searchParams.has('from');
      }, { timeout: 15_000 });
      const cleaned = navigatedTo('/login');
      await page.goto(`${webUrl}/login?from=oauth`);
      if ((await cleaned).headers()['cross-origin-opener-policy'] !== 'same-origin') {
        throw new Error('A direct /login?from=oauth visit kept a page without COOP');
      }
      // From the marked sign-in page of a real authorization, a link to
      // another page is a full load that brings that page's COOP.
      await page.close();
      page = await direct.newPage();
      await page.goto(`${webUrl}/oauth/authorize?${query}`);
      await page.waitForURL((url) => url.pathname === '/login' && url.searchParams.get('from') === 'oauth', { timeout: 15_000 });
      const license = navigatedTo('/license');
      await page.getByRole('link', { name: 'License & source' }).click();
      if ((await license).headers()['cross-origin-opener-policy'] !== 'same-origin') {
        throw new Error('A link out of the OAuth sign-in page stayed in a document without COOP');
      }
      // Next matches header paths without regard to case: a case variant of
      // the exempt path is a not-found page without COOP, and its link must
      // still be a full load.
      await page.close();
      page = await direct.newPage();
      await page.goto(`${webUrl}/OAuth/Authorize`);
      const dashboard = navigatedTo('/dashboard');
      await page.getByRole('link', { name: 'Go to Dashboard' }).click();
      if ((await dashboard).headers()['cross-origin-opener-policy'] !== 'same-origin') {
        throw new Error('A link out of a case variant of the authorization page stayed in a document without COOP');
      }
    } finally {
      await direct.close();
    }
  } finally {
    server.close();
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.__deftGetUserMediaCalls = 0;
    const originalGetUserMedia = navigator.mediaDevices?.getUserMedia;
    if (!originalGetUserMedia) return;
    navigator.mediaDevices.getUserMedia = (...args) => {
      window.__deftGetUserMediaCalls += 1;
      return originalGetUserMedia.apply(navigator.mediaDevices, args);
    };
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  try {
    // One failure boundary for the whole sign-in: a failure is reported with
    // form facts and a masked screenshot, and rethrown without its message.
    let stage = 'open';
    try {
      await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded' });
      stage = 'hydration';
      await waitForHydration(page, 15_000);
      stage = 'fill';
      await page.locator('#login-email').fill(email);
      await page.locator('#login-password').fill(password);
      stage = 'submit';
      await Promise.all([
        page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 }),
        page.getByRole('button', { name: 'Sign in', exact: true }).click(),
      ]);
    } catch (error) {
      await reportSignInFailure(page, join(process.env.DEFT_BROWSER_SMOKE_ARTIFACT_DIR || tmpdir(), 'product-browser-sign-in-failure.png'));
      throw signInError(stage, error);
    }
    record('Login through the production UI', email);

    // Check 7 option B: the four isolation headers reach the browser from the
    // production build on real (200) responses; the MCP authorization page,
    // and the sign-in page it sends a signed-out person to, keep no COOP.
    const isolation = {
      'cross-origin-opener-policy': 'same-origin',
      'origin-agent-cluster': '?1',
      'cross-origin-resource-policy': 'same-origin',
      'x-dns-prefetch-control': 'off',
    };
    const expectHeaders = async (path, expected) => {
      const response = await page.request.get(`${webUrl}${path}`, { maxRedirects: 0 });
      if (response.status() !== 200) throw new Error(`${path}: status ${response.status()}, expected 200`);
      for (const [key, value] of Object.entries(expected)) {
        if (response.headers()[key] !== value) throw new Error(`${path}: ${key} is ${response.headers()[key] ?? 'missing'}, expected ${value}`);
      }
    };
    for (const path of ['/chat', '/login', '/icon.png']) await expectHeaders(path, isolation);
    await expectHeaders('/app-experience-bootstrap.js', { ...isolation, 'cross-origin-resource-policy': 'cross-origin' });
    for (const path of ['/oauth/authorize', '/login?from=oauth']) {
      await expectHeaders(path, { ...isolation, 'cross-origin-opener-policy': 'unsafe-none' });
    }
    record('Serve the page isolation headers', 'COOP, Origin-Agent-Cluster, CORP, DNS prefetch off; /oauth/authorize and /login?from=oauth without COOP');
    await checkOAuthPopupOpener(browser, context);
    record("Keep an outside client's OAuth pop-up opener", 'signed in, and signed out with a reload of the sign-in page');

    await settle(page, '/chat');
    const general = page.getByText('general', { exact: true }).first();
    await general.click();
    const huddleControl = page.locator('button[title="Start a huddle"]');
    await huddleControl.waitFor({ state: 'visible', timeout: 10_000 });
    const mediaRequests = await page.evaluate(() => window.__deftGetUserMediaCalls ?? 0);
    if (mediaRequests !== 0) {
      throw new Error(`Rendering the huddle control requested microphone access ${mediaRequests} time(s)`);
    }
    record('Expose the huddle start control without requesting microphone access', '#general');

    const composer = page.locator('[contenteditable="true"]').last();
    await composer.waitFor({ state: 'visible', timeout: 10_000 });
    await composer.fill(chatMarker);
    await composer.press('Enter');
    const renderedMessages = page.locator('[data-message-id]').filter({ hasText: chatMarker });
    await renderedMessages.first().waitFor({ timeout: 10_000 });
    const renderedMessageCount = await renderedMessages.count();
    if (renderedMessageCount !== 1) {
      throw new Error(`Expected one rendered chat message, found ${renderedMessageCount}`);
    }
    record('Post and render a chat message', '#general');

    await settle(page, '/tasks');
    await page.getByRole('button', { name: /New task/i }).first().click();
    await page.getByPlaceholder('Task title').fill(taskMarker);
    await page.getByRole('button', { name: 'Create task', exact: true }).click();
    const createdTask = page.getByText(taskMarker, { exact: true }).first();
    await createdTask.waitFor({ timeout: 10_000 });
    record('Create a task through the production UI');

    await createdTask.click();
    await page.getByRole('heading', { name: taskMarker, exact: true }).waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Backlog', exact: true }).last().click();
    await page.getByRole('button', { name: 'To Do', exact: true }).last().click();
    await page.getByRole('button', { name: 'To Do', exact: true }).last().waitFor({ timeout: 10_000 });
    record('Update task status inline', 'Backlog -> To Do');

    await settle(page, '/inbox?tab=approvals');
    const approvalCard = page.locator('[data-approval-card]').filter({ hasText: approvalMarker });
    await approvalCard.waitFor({ state: 'visible', timeout: 10_000 });
    await approvalCard.getByText('An agent wants to post in #general', { exact: true }).waitFor({ timeout: 10_000 });
    const approveButton = approvalCard.getByRole('button', { name: 'Post message', exact: true });
    await approveButton.waitFor({ state: 'visible', timeout: 10_000 });
    const [approvalResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().includes('/api/agent/actions/') && response.url().endsWith('/approve')),
      approveButton.click(),
    ]);
    if (!approvalResponse.ok()) {
      throw new Error(`Approval returned ${approvalResponse.status()}: ${await approvalResponse.text()}`);
    }
    record('Approve a governed write from Inbox');

    await settle(page, '/chat');
    await page.getByText('general', { exact: true }).first().click();
    await page.getByText(approvalMarker, { exact: true }).waitFor({ timeout: 10_000 });
    record('Verify the approved write on its destination surface');

    for (const [path, heading] of [
      ['/settings', 'Settings'],
      ['/settings/profile', 'Profile'],
      ['/settings/apps', 'Apps'],
      ['/settings/mcp-access', 'Your connections'],
    ]) {
      await settle(page, path);
      await page.getByRole('heading', { name: heading }).first().waitFor({ timeout: 10_000 });
      if (path === '/settings/apps') {
        await page.getByRole('heading', { name: 'Build your own app', exact: true }).waitFor({ timeout: 10_000 });
        await page.getByRole('heading', { name: 'Installed', exact: false }).first().waitFor({ timeout: 10_000 });
      }
    }
    record('Navigate core settings surfaces');

    await page.getByRole('searchbox', { name: 'Search connections' }).fill('no-such-smoke-connection');
    await page.getByRole('heading', { name: 'No matching connections' }).waitFor();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await page.getByRole('button', { name: 'Add connection', exact: true }).click();
    await page.getByRole('heading', { name: 'Which app would you like to connect?', exact: true }).waitFor();
    await page.getByRole('button', { name: /^Claude Code Use a personal token/ }).click();
    await page.getByRole('button', { name: 'Review access', exact: true }).click();
    await page.getByRole('combobox', { name: 'Access level', exact: true }).selectOption('custom');
    for (const width of [1440, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const setupOverflow = await page.locator('section[aria-labelledby="setup-heading"]').evaluate((section) => section.scrollWidth - section.clientWidth);
      if (setupOverflow > 2) throw new Error(`Claude Code setup overflows its cards by ${setupOverflow}px at ${width}px`);
      await page.getByRole('button', { name: 'Continue to connect', exact: true }).click();
      await page.getByRole('textbox', { name: 'Connection name', exact: true }).fill('Smoke test draft');
      const commandOverflow = await page.getByRole('textbox', { name: 'Connection name', exact: true }).evaluate((input) => {
        const section = input.closest('section');
        return section.scrollWidth - section.clientWidth;
      });
      if (commandOverflow > 2) throw new Error(`Claude Code command expands its card at ${width}px`);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByRole('button', { name: 'Continue to connect', exact: true }).click();
      if (await page.getByRole('textbox', { name: 'Connection name', exact: true }).inputValue() !== 'Smoke test draft') {
        throw new Error('Connection name was lost between setup steps');
      }
      await page.getByRole('button', { name: 'Back', exact: true }).click();
    }
    record('Claude Code custom permissions stay inside setup cards at desktop, tablet and mobile widths');

    for (const checkbox of await page.getByRole('checkbox').all()) await checkbox.uncheck();
    if (await page.getByRole('button', { name: 'Continue to connect', exact: true }).isEnabled()) {
      throw new Error('Setup permits an empty permission selection');
    }
    await page.getByRole('checkbox', { name: 'Read tasks, comments and progress', exact: true }).check();
    await page.getByRole('button', { name: 'Continue to connect', exact: true }).click();
    const personalConnectionName = `Browser smoke ${Date.now()}`;
    await page.getByRole('textbox', { name: 'Connection name', exact: true }).fill(personalConnectionName);
    await page.getByRole('button', { name: 'Generate token', exact: true }).click();
    await page.getByRole('checkbox', { name: 'I have saved this token securely.', exact: true }).waitFor({ timeout: 10_000 });
    if (await page.getByRole('button', { name: 'Check connection', exact: true }).isEnabled()) {
      throw new Error('Setup skipped the one-time token acknowledgement');
    }
    await page.getByRole('checkbox', { name: 'I have saved this token securely.', exact: true }).check();
    await page.getByRole('button', { name: 'Check connection', exact: true }).click();
    await page.getByRole('heading', { name: 'Waiting for the first request', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Your connections', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Search connections' }).fill(personalConnectionName);
    await page.getByText(personalConnectionName, { exact: true }).click();
    await page.getByRole('button', { name: 'Revoke access', exact: true }).click();
    await page.getByRole('button', { name: 'Keep connection', exact: true }).click();
    await page.getByRole('button', { name: 'Revoke access', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm revoke', exact: true }).click();
    await page.getByRole('heading', { name: 'No matching connections', exact: true }).waitFor();
    await page.getByRole('button', { name: /^Connection history/ }).click();
    await page.locator('summary').filter({ hasText: personalConnectionName }).waitFor();
    record('Create, acknowledge, inspect and revoke a personal connection without exposing its token');

    await page.setViewportSize({ width: 1440, height: 900 });
    // Settings → Modules now opens the one Apps page; Contacts installs in one click there.
    await settle(page, '/settings/modules');
    await page.waitForURL((url) => url.pathname === '/settings/apps', { timeout: 10_000 });
    await page.getByRole('heading', { name: 'Build your own app', exact: true }).waitFor({ timeout: 10_000 });
    const installContacts = page.getByRole('button', { name: 'Install Contacts', exact: true });
    if (await installContacts.count()) {
      await installContacts.click();
      await page.getByText('Contacts is installed.', { exact: false }).first().waitFor({ timeout: 15_000 });
    }
    await settle(page, '/modules/contacts/contacts');
    const collectionTabs = page.getByRole('tablist', { name: /contacts record types/i });
    await collectionTabs.waitFor({ state: 'visible', timeout: 10_000 });
    const collectionAside = page.locator('aside').filter({ hasText: /^Collections$/ });
    if (await collectionAside.count()) {
      throw new Error('Desktop Contacts still renders a second collections sidebar');
    }
    for (const label of ['Contacts', 'Companies', 'Deals', 'Activities']) {
      await collectionTabs.getByRole('tab', { name: label, exact: true }).waitFor({ state: 'visible' });
    }
    await collectionTabs.getByRole('tab', { name: 'Companies', exact: true }).click();
    await page.waitForURL((url) => url.pathname.includes('/modules/contacts/companies'), { timeout: 10_000 });
    record('Contacts uses collection tabs without a second left rail');

    await page.setViewportSize({ width: 390, height: 844 });
    const mobilePaths = ['/chat', '/tasks', '/knowledge', '/calendar', '/notes', '/inbox', '/settings', '/modules/contacts/contacts'];
    for (const path of mobilePaths) {
      await settle(page, path);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 2) throw new Error(`${path} overflows the mobile viewport by ${overflow}px`);
    }
    record('Core mobile surfaces avoid document-level horizontal overflow', `${mobilePaths.length} routes`);

    // The person's theme is on the page from the first paint: before any script file, on the sign-in page and
    // on the signed-in app's loader, light and dark, desktop and phone (theme-first-paint-check.mjs).
    const themeChecks = await checkThemeFirstPaint(browser, webUrl, await context.storageState());
    record('The theme is on the page from the first paint, and nothing flips after mount', `${themeChecks.length} cases`);
    for (const line of themeChecks) console.log(`       ${line}`);

    if (pageErrors.length > 0) {
      throw new Error(`Browser page errors: ${pageErrors.join(' | ')}`);
    }
    record('No uncaught browser page errors');

    console.log(`\nProduct browser smoke passed: ${results.length} checks`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error('[FAIL] Product browser smoke');
  console.error(error);
  process.exitCode = 1;
});
