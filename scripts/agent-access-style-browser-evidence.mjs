// Browser evidence for #836: the styling of the AI employee access page
// ("What this employee can do"). In Larkspur Freight, Nadia Brook (owner)
// opens Release Scribe's access page, which is set to "Post messages only"
// for #release-notes, so the whole form shows: the choice, the channel list
// and Save. Three shots of the real app: desktop light, desktop dark, and
// phone width 390 px (light). Before each shot the script checks, in the
// page, that Save is a button named "Save" filled with the Settings action
// colour with white text and at least 40px tall, that the heading's text
// stays inside the page padding, and that nothing scrolls sideways. Runs on
// GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-agent-access-style-evidence.ts).
// summary.json lists each check; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_AGENT_ACCESS_STYLE_FIXTURE_PATH;
const output = process.env.DEFT_AGENT_ACCESS_STYLE_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { nadia, employee, channels } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const SETTINGS_ACTION = 'rgb(112, 86, 220)';
await mkdir(output, { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const pageText = (page) => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));

async function signIn(page, who) {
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

const accessHref = `${base}/settings/agent-employees/${encodeURIComponent(employee.id)}/access`;
const browser = await chromium.launch({ headless: true });

async function journey(name, { viewport = DESKTOP, theme = 'light' } = {}, run) {
  const context = await browser.newContext({ viewport, locale: 'en-US', colorScheme: theme });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage not ready */ } }, theme);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  try {
    await run(page);
  } catch (error) {
    await page.screenshot({ path: path.join(output, `failure-${name}.png`), fullPage: true }).catch(() => undefined);
    console.log('URL', page.url());
    console.log((await pageText(page).catch(() => '')).slice(-3000));
    throw error;
  } finally {
    await context.close();
  }
}

/** Measured in the page: Save's look, the heading's edges, sideways scroll. */
function measure() {
  const save = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Save');
  const saveStyle = save ? getComputedStyle(save) : null;
  const heading = [...document.querySelectorAll('h1')].find((node) => node.textContent.includes('What this employee can do'));
  const range = document.createRange();
  if (heading) range.selectNodeContents(heading);
  const rects = heading ? [...range.getClientRects()].filter((rect) => rect.width > 0) : [];
  let scroller = heading?.parentElement ?? null;
  while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  return {
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    save: save ? { type: save.getAttribute('type'), background: saveStyle.backgroundColor, color: saveStyle.color, height: save.getBoundingClientRect().height } : null,
    heading: rects.length ? {
      left: Math.min(...rects.map((rect) => rect.left)),
      right: Math.max(...rects.map((rect) => rect.right)),
      lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
    } : null,
    width: window.innerWidth,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    scrollerOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
  };
}

async function accessShot(page, name, theme) {
  await signIn(page, nadia);
  await page.goto(accessHref, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: /What this employee can do/ }).waitFor();
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await save.waitFor();
  await page.getByRole('checkbox', { name: channels.releaseNotes.name, exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);
  const where = name;
  check(`${where}: the page names the employee`, (await pageText(page)).includes(employee.name));
  check(`${where}: "Post messages only" is chosen and #${channels.releaseNotes.name} is ticked`,
    await page.getByRole('radio', { name: /^Post messages only/ }).isChecked()
      && await page.getByRole('checkbox', { name: channels.releaseNotes.name, exact: true }).isChecked());
  check(`${where}: exactly one button named "Save"`, (await save.count()) === 1, await save.count());
  const m = await page.evaluate(measure);
  check(`${where}: the page is in the ${theme} theme`, m.theme === theme, m.theme);
  check(`${where}: Save is a button that doesn't submit a form`, m.save?.type === 'button', m.save?.type);
  check(`${where}: Save is filled with the Settings action colour`, m.save?.background === SETTINGS_ACTION, m.save?.background);
  check(`${where}: Save's text is white`, m.save?.color === 'rgb(255, 255, 255)', m.save?.color);
  check(`${where}: Save is at least 40px tall`, (m.save?.height ?? 0) >= 40, m.save?.height);
  check(`${where}: the heading's text starts at least 16px from the left edge`, (m.heading?.left ?? 0) >= 16, m.heading?.left);
  check(`${where}: the heading's text ends at least 16px from the right edge`, m.heading && m.width - m.heading.right >= 16,
    m.heading ? `${Math.round((m.width - m.heading.right) * 10) / 10}px, ${m.heading.lines} line(s)` : 'no heading');
  check(`${where}: nothing scrolls sideways`, m.pageOverflow <= 0 && m.scrollerOverflow <= 0, `page ${m.pageOverflow}px, page column ${m.scrollerOverflow}px`);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
  screenshots.push(name);
}

let failed = null;
try {
  // The dev server compiles the page on its first visit; visit it once first.
  await journey('warm-up', {}, async (page) => {
    await signIn(page, nadia);
    await page.goto(accessHref, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Save', exact: true }).waitFor();
  });
  await journey('access-page-light', { theme: 'light' }, (page) => accessShot(page, 'access-page-light', 'light'));
  await journey('access-page-dark', { theme: 'dark' }, (page) => accessShot(page, 'access-page-dark', 'dark'));
  await journey('access-page-phone-390', { viewport: PHONE, theme: 'light' }, (page) => accessShot(page, 'access-page-phone-390', 'light'));
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 836,
    total: checks.length,
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    screenshots, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Agent access page style evidence passed: ${checks.length} checks, ${screenshots.length} screenshots.`);
