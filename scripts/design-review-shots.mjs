// Screenshots for a design review of the web app and the public website. CI only
// (see .github/workflows/design-review-shots.yml). Nothing here changes the product.
//
//   DEFT_SHOTS_PART=app      every app screen, signed out and signed in, at 1280 wide in light mode and 390 wide in
//                            dark mode, against a disposable database seeded with made-up people.
//   DEFT_SHOTS_PART=website  every public page of the live website at the same two views.
//
// For each shot it also writes a .json of what the page is built from (fonts, sizes, weights, gradients, glows,
// uppercase tracked labels, looping animations, emoji, exclamation marks) and a .txt of its visible text, so the
// review can cite what it saw. Writes summary.json with every shot and any failure.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const part = process.env.DEFT_SHOTS_PART;
const output = process.env.DEFT_SHOTS_DIR;
if (!output || !['app', 'website'].includes(part ?? '')) throw new Error('DEFT_SHOTS_DIR and DEFT_SHOTS_PART=app|website are required');
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const site = (process.env.DEFT_SITE_URL ?? 'https://deft.ing').replace(/\/+$/, '');
const budgetMs = Number(process.env.DEFT_SHOTS_BUDGET_MS ?? 45 * 60_000);
const deadline = Date.now() + budgetMs;

const VIEWS = [
  { key: 'laptop-light', viewport: { width: 1280, height: 800 }, theme: 'light', phone: false },
  { key: 'phone-dark', viewport: { width: 390, height: 844 }, theme: 'dark', phone: true },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const shots = [];
const failures = [];

async function writeSummary() {
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    part, commit: process.env.GITHUB_SHA ?? null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    site: part === 'website' ? site : undefined,
    totals: { shots: shots.length, failures: failures.length },
    shots, failures,
  }, null, 2));
}

/** What the visible page is built from. Runs in the page. */
const measure = () => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const els = [...document.querySelectorAll('body *')].filter((el) => !['SCRIPT', 'STYLE', 'NOSCRIPT', 'svg', 'path'].includes(el.tagName) && visible(el));
  const count = (map, key) => { map[key] = (map[key] ?? 0) + 1; };
  const fonts = {}; const sizes = {}; const weights = {}; const radii = {}; const textColors = {}; const bgColors = {};
  const gradients = []; const glows = []; const uppercase = []; const looping = []; const gradientText = []; const blur = [];
  const label = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 6).join('.') : '';
    const text = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}${text ? ` "${text}"` : ''}`;
  };
  const grayish = (rgba) => {
    const m = rgba.match(/rgba?\(([^)]+)\)/);
    if (!m) return true;
    const [r, g, b] = m[1].split(',').map((v) => parseFloat(v));
    return Math.max(r, g, b) - Math.min(r, g, b) < 24;
  };
  for (const el of els) {
    const s = getComputedStyle(el);
    const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (ownText) {
      count(fonts, s.fontFamily.split(',')[0].replace(/["']/g, '').trim());
      count(sizes, s.fontSize);
      count(weights, s.fontWeight);
      count(textColors, s.color);
      const ls = parseFloat(s.letterSpacing);
      const fs = parseFloat(s.fontSize);
      if (s.textTransform === 'uppercase' && uppercase.length < 25) uppercase.push(`${label(el)} ls=${s.letterSpacing} fs=${s.fontSize}`);
      else if (!Number.isNaN(ls) && fs < 16 && ls < -0.1 && uppercase.length < 25) uppercase.push(`NEG-TRACKING ${label(el)} ls=${s.letterSpacing} fs=${s.fontSize}`);
      if ((s.backgroundClip === 'text' || s.webkitBackgroundClip === 'text') && gradientText.length < 15) gradientText.push(label(el));
    }
    if (s.backgroundImage && s.backgroundImage.includes('gradient') && gradients.length < 25) gradients.push(`${label(el)} :: ${s.backgroundImage.slice(0, 160)}`);
    if (s.boxShadow && s.boxShadow !== 'none') {
      const colored = (s.boxShadow.match(/rgba?\([^)]+\)/g) ?? []).some((c) => !grayish(c));
      if (colored && glows.length < 20) glows.push(`${label(el)} :: ${s.boxShadow.slice(0, 140)}`);
    }
    if (s.animationName && s.animationName !== 'none' && s.animationIterationCount === 'infinite' && looping.length < 20) looping.push(`${label(el)} :: ${s.animationName} ${s.animationDuration}`);
    if ((s.filter.includes('blur') || s.backdropFilter?.includes('blur')) && blur.length < 15) blur.push(`${label(el)} :: ${s.filter} ${s.backdropFilter ?? ''}`);
    if (s.borderTopLeftRadius !== '0px') count(radii, s.borderTopLeftRadius);
    if (s.backgroundColor !== 'rgba(0, 0, 0, 0)') count(bgColors, s.backgroundColor);
  }
  const text = document.body.innerText || '';
  const emoji = [...new Set(text.match(/\p{Extended_Pictographic}/gu) ?? [])];
  const exclaim = (text.match(/[^\n]{0,50}!(?![=])[^\n]{0,20}/g) ?? []).slice(0, 15);
  const top = (map, n = 12) => Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    title: document.title, url: location.href,
    pageHeight: document.documentElement.scrollHeight,
    fonts: top(fonts, 6), sizes: top(sizes, 16), weights: top(weights, 8), radii: top(radii, 12),
    textColors: top(textColors, 12), bgColors: top(bgColors, 12),
    gradients, gradientText, glows, uppercase, looping, blur, emoji, exclaim,
    transitionAll: els.filter((el) => getComputedStyle(el).transitionProperty === 'all').length,
  };
};

async function shoot(page, dir, name, { full = true, extraTop = false } = {}) {
  if (Date.now() > deadline) throw new Error('time budget used up');
  const n = String(shots.length + 1).padStart(3, '0');
  const file = `${dir}/${n}-${name}`;
  await mkdir(path.join(output, dir), { recursive: true });
  if (extraTop) await page.screenshot({ path: path.join(output, `${file}-top.png`) });
  await page.screenshot({ path: path.join(output, `${file}.png`), fullPage: full, scale: 'css' });
  const facts = await page.evaluate(measure).catch((error) => ({ error: String(error?.message ?? error) }));
  const text = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
  await writeFile(path.join(output, `${file}.json`), JSON.stringify(facts, null, 1));
  await writeFile(path.join(output, `${file}.txt`), `${page.url()}\n\n${text.slice(0, 12_000)}`);
  shots.push({ file: `${file}.png`, name, url: page.url() });
  console.log(`SHOT ${file}.png  ${page.url()}`);
  await writeSummary();
}

async function attempt(label, run) {
  try { await run(); } catch (error) {
    failures.push({ label, error: String(error?.message ?? error).slice(0, 600) });
    console.log(`FAIL ${label} :: ${String(error?.message ?? error).split('\n')[0]}`);
    await writeSummary();
  }
}

const browser = await chromium.launch({ headless: true });

async function newContext(view) {
  const context = await browser.newContext({
    viewport: view.viewport,
    ...(view.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { deviceScaleFactor: 1 }),
    colorScheme: view.theme,
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* no storage */ } }, view.theme);
  context.setDefaultTimeout(20_000);
  context.setDefaultNavigationTimeout(90_000);
  return context;
}

// ── The live website ────────────────────────────────────────────────────────────────────────────────────────────
const SITE_PAGES = [
  '/', '/workspace', '/chat', '/tasks', '/knowledge', '/calendar', '/notes', '/dashboard', '/agents', '/security',
  '/apps', '/architecture', '/open-source', '/use-cases', '/pricing', '/request-demo', '/about', '/changelog',
  '/roadmap', '/walkthrough', '/tour', '/docs', '/docs/quick-start', '/docs/first-workspace', '/docs/mcp-access',
  '/docs/troubleshooting', '/privacy', '/terms', '/this-page-does-not-exist',
];

async function settleSite(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  // Scroll through once so lazy images and scroll-triggered sections are drawn, then go back to the top.
  const height = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
  for (let y = 0; y < Math.min(height, 30_000); y += 500) {
    await page.evaluate((top) => window.scrollTo(0, top), y).catch(() => {});
    await sleep(90);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await sleep(1_200);
}

async function website() {
  for (const view of VIEWS) {
    const context = await newContext(view);
    const page = await context.newPage();
    for (const route of SITE_PAGES) {
      await attempt(`website ${view.key} ${route}`, async () => {
        await page.goto(`${site}${route}`, { waitUntil: 'load', timeout: 60_000 });
        await settleSite(page);
        await shoot(page, `website/${view.key}`, slug(route === '/' ? 'home' : route), { extraTop: true });
      });
    }
    if (view.phone) {
      await attempt('website phone menu', async () => {
        await page.goto(`${site}/`, { waitUntil: 'load' });
        await settleSite(page);
        const button = page.getByRole('button', { name: /menu|navigation/i }).first();
        await button.click({ timeout: 5_000 });
        await sleep(600);
        await shoot(page, `website/${view.key}`, 'home-menu-open', { full: false });
      });
    }
    await context.close();
  }
}

// ── The app ─────────────────────────────────────────────────────────────────────────────────────────────────────
async function waitForApp(page) {
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 90_000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
  await sleep(1_500);
}

async function signIn(page, person, password) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await waitForApp(page);
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(password);
  await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
    page.getByRole('button', { name: /^Sign in$/ }).click(),
  ]);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 90_000 });
  await waitForApp(page);
}

async function app() {
  const fixture = JSON.parse(await readFile(process.env.DEFT_SHOTS_FIXTURE_PATH, 'utf8'));
  const sp = fixture.spaces;
  const signedOut = [
    ['sign-in', '/login'],
    ['sign-up', '/signup'],
    ['forgot-password', '/forgot-password'],
    ['reset-password-no-token', '/reset-password'],
    ['invite-accept', `/invite#token=${encodeURIComponent(fixture.inviteToken)}`],
    ['licence', '/license'],
    ['not-found', '/this-page-does-not-exist'],
  ];
  const signedIn = [
    ['dashboard', '/dashboard'],
    ['chat-general', `/chat?space=${sp.general}`],
    ['chat-print-floor', `/chat?space=${sp.printFloor}`],
    ['chat-thread', `/chat?space=${sp.printFloor}&thread=${fixture.threadParent}`],
    ['chat-dm', `/chat?space=${sp.dm}`],
    ['chat-public-space-preview', `/chat?space=${sp.paperSamples}`],
    ['tasks-board', `/tasks?project=${fixture.projects.fest}`],
    ['tasks-table', `/tasks?project=${fixture.projects.fest}&view=table`],
    ['tasks-timeline', `/tasks?project=${fixture.projects.fest}&view=timeline`],
    ['tasks-calendar', `/tasks?project=${fixture.projects.fest}&view=calendar`],
    ['tasks-my', '/tasks?view=my'],
    ['task-detail', `/tasks?project=${fixture.projects.fest}&task=${fixture.taskKey}`],
    ['tasks-new-dialog', `/tasks?project=${fixture.projects.fest}&new=1`],
    ['tasks-empty-project', `/tasks?project=${fixture.projects.empty}`],
    ['knowledge', '/knowledge'],
    ['knowledge-graph', '/knowledge?view=graph'],
    ['knowledge-activity', '/knowledge?view=activity'],
    ['knowledge-stats', '/knowledge?view=stats'],
    ['notes', '/notes'],
    ['note-open', `/notes?id=${fixture.noteId}`],
    ['calendar', '/calendar'],
    ['inbox', '/inbox'],
    ['approvals', '/approvals'],
    ['reminders', '/reminders'],
    ['email', '/email'],
    ['library', '/library'],
    ['skills', '/skills'],
    ['modules', '/modules'],
    ['settings', '/settings'],
    ['settings-profile', '/settings/profile'],
    ['settings-members', '/settings/members'],
    ['settings-teams', '/settings/teams'],
    ['settings-groups', '/settings/groups'],
    ['settings-projects', '/settings/projects'],
    ['settings-tags', '/settings/tags'],
    ['settings-workflows', '/settings/workflows'],
    ['settings-ai', '/settings/ai'],
    ['settings-agent', '/settings/agent'],
    ['settings-agent-employees', '/settings/agent-employees'],
    ['settings-agent-employees-create', '/settings/agent-employees/create'],
    ['settings-api-access', '/settings/api-access'],
    ['settings-mcp-access', '/settings/mcp-access'],
    ['settings-apps', '/settings/apps'],
    ['settings-apps-private-resources', '/settings/apps/private-resources'],
    ['settings-calendar', '/settings/calendar'],
    ['settings-integrations', '/settings/integrations'],
    ['settings-library', '/settings/library'],
    ['settings-modules', '/settings/modules'],
  ];

  for (const view of VIEWS) {
    const dir = `app/${view.key}`;
    const out = await newContext(view);
    const page = await out.newPage();
    for (const [name, route] of signedOut) {
      await attempt(`${view.key} ${name}`, async () => {
        await page.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
        await waitForApp(page);
        await shoot(page, dir, name);
      });
    }
    await out.close();

    const context = await newContext(view);
    const signed = await context.newPage();
    await attempt(`${view.key} sign in`, () => signIn(signed, fixture.owner, fixture.password));
    for (const [name, route] of signedIn) {
      await attempt(`${view.key} ${name}`, async () => {
        await signed.goto(`${base}${route}`, { waitUntil: 'domcontentloaded' });
        await waitForApp(signed);
        await shoot(signed, dir, name);
      });
    }

    // Shared chrome and states.
    await attempt(`${view.key} command palette`, async () => {
      await signed.goto(`${base}/chat?space=${sp.general}`, { waitUntil: 'domcontentloaded' });
      await waitForApp(signed);
      await signed.keyboard.press('Control+k');
      await sleep(800);
      await shoot(signed, dir, 'command-palette', { full: false });
      await signed.keyboard.press('Escape');
    });
    await attempt(`${view.key} search typed`, async () => {
      await signed.keyboard.press('Control+k');
      await sleep(500);
      await signed.keyboard.type('roller', { delay: 40 });
      await sleep(1_500);
      await shoot(signed, dir, 'search-results', { full: false });
      await signed.keyboard.press('Escape');
    });
    if (view.phone) {
      await attempt(`${view.key} mobile navigation`, async () => {
        await signed.goto(`${base}/chat?space=${sp.general}`, { waitUntil: 'domcontentloaded' });
        await waitForApp(signed);
        const button = signed.getByRole('button', { name: /menu|navigation|sidebar|open nav/i }).first();
        await button.click({ timeout: 5_000 });
        await sleep(700);
        await shoot(signed, dir, 'mobile-navigation-open', { full: false });
      });
    } else {
      await attempt(`${view.key} account menu`, async () => {
        await signed.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
        await waitForApp(signed);
        const button = signed.getByRole('button', { name: /Ines Okafor|account|profile|user menu|workspace menu/i }).first();
        await button.click({ timeout: 5_000 });
        await sleep(600);
        await shoot(signed, dir, 'account-menu-open', { full: false });
        await signed.keyboard.press('Escape');
      });
    }
    await attempt(`${view.key} loading state`, async () => {
      await signed.route(`${api}/api/tasks**`, async (route) => { await sleep(6_000); await route.continue().catch(() => {}); });
      await signed.route(`${api}/api/projects**`, async (route) => { await sleep(6_000); await route.continue().catch(() => {}); });
      await signed.goto(`${base}/tasks?project=${fixture.projects.wedding}`, { waitUntil: 'domcontentloaded' });
      await sleep(2_000);
      await shoot(signed, dir, 'tasks-loading', { full: false });
      await signed.unrouteAll({ behavior: 'ignoreErrors' });
    });
    await attempt(`${view.key} error state`, async () => {
      await signed.route(`${api}/api/projects**`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error","code":"INTERNAL_ERROR"}' }));
      await signed.route(`${api}/api/tasks**`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error","code":"INTERNAL_ERROR"}' }));
      await signed.goto(`${base}/tasks?project=${fixture.projects.wedding}`, { waitUntil: 'domcontentloaded' });
      await waitForApp(signed);
      await shoot(signed, dir, 'tasks-error', { full: false });
      await signed.unrouteAll({ behavior: 'ignoreErrors' });
    });
    await attempt(`${view.key} toast after saving profile`, async () => {
      await signed.goto(`${base}/settings/profile`, { waitUntil: 'domcontentloaded' });
      await waitForApp(signed);
      const save = signed.getByRole('button', { name: /^Save/ }).first();
      await save.click({ timeout: 5_000 });
      await sleep(700);
      await shoot(signed, dir, 'toast-after-save', { full: false });
    });
    await context.close();
  }
}

try {
  await mkdir(output, { recursive: true });
  if (part === 'website') await website();
  else await app();
} finally {
  await writeSummary();
  await browser.close();
}
console.log(`Done: ${shots.length} shots, ${failures.length} failures.`);
