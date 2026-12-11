// Evidence for "refresh limits per session; quieter reconnect": twelve made-up
// people behind one address, all with expired access tokens, open Deft at the
// same moment. For each screen it records every POST /api/auth/refresh and its
// status, whether the full-page "Reconnecting to Deft" screen ever showed (and
// for how long), whether the person was sent to sign-in, and when the
// workspace became usable. Runs on GitHub Actions only, against a synthetic
// workspace (seed-refresh-burst-evidence.ts). Tokens are never logged.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_BURST_FIXTURE_PATH;
const output = process.env.DEFT_BURST_EVIDENCE_DIR;
const scenario = process.env.DEFT_BURST_SCENARIO ?? 'burst';
const expect = process.env.DEFT_BURST_EXPECT ?? 'none'; // none | all-usable | quiet-backoff
const windowMs = Number(process.env.DEFT_BURST_WINDOW_MS ?? 90_000);
if (!fixturePath || !output) throw new Error('Synthetic fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const dir = path.join(output, scenario);
await mkdir(dir, { recursive: true });

const log = [];
const note = (line) => { log.push(line); console.log(line); };
const browser = await chromium.launch({ headless: true });

async function contextFor(person, video) {
  const context = await browser.newContext({
    viewport: { width: 800, height: 560 },
    ...(video ? { recordVideo: { dir: path.join(dir, 'videos'), size: { width: 800, height: 560 } } } : {}),
  });
  // Put the stored login in place once, before Deft's own scripts run, as a returning browser has it.
  await context.addInitScript(([access, refresh, origin]) => {
    if (location.origin !== origin || localStorage.getItem('deft-burst-seeded')) return;
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
    localStorage.setItem('deft-burst-seeded', '1');
  }, [person.accessToken, person.refreshToken, new URL(base).origin]);
  return context;
}

const workspace = (page) => page.locator('main[data-print-shell-main]');
const reconnectScreen = (page) => page.getByRole('heading', { name: 'Reconnecting to Deft' });
const quietStatus = (page) => page.getByRole('status').filter({ hasText: 'Reconnecting…' });

try {
  // Warm the web server (first compile of the signed-in pages) with a valid session, outside the burst.
  const warm = await contextFor(fixture.warm, false);
  const warmPage = await warm.newPage();
  await warmPage.goto(base + '/dashboard', { waitUntil: 'domcontentloaded', timeout: 300_000 });
  await workspace(warmPage).waitFor({ timeout: 300_000 });
  await warm.close();
  note(`[${scenario}] web server warmed up`);

  const screens = [];
  let start = Date.now();
  for (const person of fixture.people) {
    const context = await contextFor(person, true);
    const page = await context.newPage();
    const screen = { name: person.name, context, page, refresh: [], reconnectMs: 0, reconnectSeen: false, quietSeen: false, signedOut: false, usableAtMs: null, pageErrors: [] };
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/api/auth/refresh' && response.request().method() === 'POST') {
        screen.refresh.push({ atMs: Date.now() - start, status: response.status(), retryAfter: response.headers()['retry-after'] ?? null });
      }
    });
    page.on('pageerror', (error) => screen.pageErrors.push(error.message));
    screens.push(screen);
  }

  // Everyone opens Deft at the same moment.
  start = Date.now();
  note(`[${scenario}] ${screens.length} people open /dashboard at once from one address`);
  await Promise.all(screens.map((screen) => screen.page.goto(base + '/dashboard', { waitUntil: 'commit', timeout: 120_000 })));

  const tickMs = 500;
  let shotEarly = false;
  while (Date.now() - start < windowMs) {
    await Promise.all(screens.map(async (screen) => {
      const { page } = screen;
      const [reconnect, quiet, usable] = await Promise.all([
        reconnectScreen(page).isVisible().catch(() => false),
        quietStatus(page).isVisible().catch(() => false),
        workspace(page).isVisible().catch(() => false),
      ]);
      if (reconnect) { screen.reconnectSeen = true; screen.reconnectMs += tickMs; }
      if (quiet) screen.quietSeen = true;
      if (new URL(page.url()).pathname.startsWith('/login')) screen.signedOut = true;
      if (usable && screen.usableAtMs === null) screen.usableAtMs = Date.now() - start;
    }));
    if (!shotEarly && Date.now() - start > 15_000) {
      shotEarly = true;
      await Promise.all(screens.map((screen, i) => screen.page.screenshot({ path: path.join(dir, `t15s-${String(i + 1).padStart(2, '0')}-${screen.name}.png`) })));
    }
    await new Promise((resolve) => setTimeout(resolve, tickMs));
  }
  await Promise.all(screens.map((screen, i) => screen.page.screenshot({ path: path.join(dir, `end-${String(i + 1).padStart(2, '0')}-${screen.name}.png`) })));
  for (const screen of screens) await screen.context.close();

  const people = screens.map((screen) => ({
    name: screen.name,
    refreshCalls: screen.refresh.length,
    refresh429: screen.refresh.filter((r) => r.status === 429).length,
    refreshOk: screen.refresh.filter((r) => r.status === 200).length,
    refreshTimesMs: screen.refresh.map((r) => `${r.atMs}:${r.status}`),
    reconnectScreenSeen: screen.reconnectSeen,
    reconnectScreenSeconds: Math.round(screen.reconnectMs / 1000),
    quietStatusSeen: screen.quietSeen,
    signedOut: screen.signedOut,
    usableAfterSeconds: screen.usableAtMs === null ? null : Math.round(screen.usableAtMs / 100) / 10,
    pageErrors: screen.pageErrors.length,
  }));
  const totals = {
    people: people.length,
    refreshCalls: people.reduce((n, p) => n + p.refreshCalls, 0),
    refresh429: people.reduce((n, p) => n + p.refresh429, 0),
    usable: people.filter((p) => p.usableAfterSeconds !== null).length,
    reconnectScreens: people.filter((p) => p.reconnectScreenSeen).length,
    longestReconnectSeconds: Math.max(0, ...people.map((p) => p.reconnectScreenSeconds)),
    signedOut: people.filter((p) => p.signedOut).length,
    slowestUsableSeconds: Math.max(0, ...people.map((p) => p.usableAfterSeconds ?? 0)),
    maxRefreshCallsOnePerson: Math.max(0, ...people.map((p) => p.refreshCalls)),
  };
  await writeFile(path.join(dir, 'results.json'), JSON.stringify({ scenario, windowSeconds: windowMs / 1000, totals, people }, null, 2));
  for (const p of people) {
    note(`[${scenario}] ${p.name}: refresh ${p.refreshCalls} (429: ${p.refresh429}), reconnect screen ${p.reconnectScreenSeen ? p.reconnectScreenSeconds + ' s' : 'never'}, quiet status ${p.quietStatusSeen ? 'shown' : 'not shown'}, signed out ${p.signedOut ? 'YES' : 'no'}, usable after ${p.usableAfterSeconds ?? 'never'} s`);
  }
  note(`[${scenario}] totals ${JSON.stringify(totals)}`);

  if (expect === 'all-usable') {
    assert.equal(totals.usable, 12, 'every screen reaches the workspace');
    assert.equal(totals.reconnectScreens, 0, 'no full-page reconnect screen');
    assert.equal(totals.signedOut, 0, 'nobody is signed out');
    assert.equal(totals.refresh429, 0, 'no refresh is refused');
  } else if (expect === 'quiet-backoff') {
    assert.ok(totals.refresh429 > 0, 'this run forces some refreshes to be refused');
    assert.equal(totals.reconnectScreens, 0, 'a refused refresh never shows the full-page reconnect screen');
    assert.equal(totals.signedOut, 0, 'nobody is signed out');
    assert.equal(totals.usable, 12, 'every screen reaches the workspace once the wait is over');
    assert.ok(totals.maxRefreshCallsOnePerson <= 8, 'refused screens back off instead of retrying every few seconds');
  }
  note(`[${scenario}] PASS (${expect})`);
} catch (error) {
  note(`[${scenario}] FAIL ${error && error.message}`);
  throw error;
} finally {
  await writeFile(path.join(dir, 'run.log'), log.join('\n') + '\n');
  await browser.close();
}
