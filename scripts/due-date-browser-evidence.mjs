// Browser evidence for #749: a task's due date is the same calendar date for a
// viewer in New York and one in India. Runs on GitHub Actions only, against a
// made-up workspace (apps/api/test/fixtures/seed-due-date-evidence.ts), on a
// date that New York and India share (05:00 to 18:30 UTC).
//
// Journeys, one continuous video each:
//   new-york        desktop, light: Nora Quinn, browser in America/New_York (and the team page)
//   india           desktop, dark:  Ravi Menon, browser in Asia/Kolkata
//   new-york-phone  390x844, light: Nora Quinn again, on a phone
//
// Every screenshot is taken only after what it shows has been checked.
// summary.json lists each check; the process exits non-zero if one fails.
// The browser runs in slow motion, each step is named in a caption bar (hidden
// in screenshots), each finished step is held on screen, and each video runs
// 30 to 120 seconds of real steps (no padding at the end).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_DUE_DATE_FIXTURE_PATH;
const output = process.env.DEFT_DUE_DATE_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const PHONE = { width: 390, height: 844 };
const SLOW_MO_MS = 300;
const HOLD_MS = 4000;
const CAPTION_READ_MS = 2500;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 120;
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
/** Hold the finished step on screen, then take the picture without the caption bar. */
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};

const T = Object.fromEntries(Object.entries(fixture.tasks).map(([number, task]) => [number, task.title]));
const allTitles = Object.values(T);
const monthDay = (key, withYear = false) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC',
});
const tasksHref = (extra = '') => `${base}/tasks?project=${encodeURIComponent(fixture.projectId)}${extra}`;

/** The page's own text, without the caption bar. */
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});

/** The text of the element that holds `title` and no other task: a card or a row. */
async function itemText(page, title, scope = page) {
  const element = scope.getByText(title, { exact: true }).first();
  await element.waitFor();
  const others = allTitles.filter((other) => other !== title);
  return element.evaluate((node, otherTitles) => {
    let item = node;
    for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (otherTitles.some((other) => parent.textContent.includes(other))) break;
      item = parent;
    }
    return item.innerText.replace(/\s+/g, ' ');
  }, others);
}

async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { viewer, theme = 'light', phone = false }, run) {
  const context = await browser.newContext({
    viewport: phone ? PHONE : DESKTOP,
    timezoneId: viewer.zone,
    locale: 'en-US',
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
    recordVideo: { dir: path.join(output, 'videos', 'raw'), size: phone ? PHONE : DESKTOP_VIDEO },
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
  const where = `${viewer.name} (${viewer.zone}${phone ? ', phone' : ''}${theme === 'dark' ? ', dark' : ''})`;
  try {
    await run(page, where);
    const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
    videos.push({ file: `videos/${name}.webm`, seconds });
    check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds of real steps`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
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

/** The dashboard's Today widget: this viewer's own task due today, and their overdue one. */
async function dashboardToday(page, where, { todayTitle, overdueTitle, label }) {
  await caption(page, `${where}: the dashboard's Today widget. Today is ${monthDay(fixture.today, true)} here`);
  await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
  const widget = page.locator('.today-widget-container').first();
  await widget.getByText(todayTitle, { exact: true }).waitFor();
  check(`${where}: the browser is in ${where.includes('Kolkata') ? 'Asia/Kolkata' : 'America/New_York'}`,
    // Chromium reports Kolkata by its older ICU name, Asia/Calcutta.
    (where.includes('Kolkata') ? ['Asia/Kolkata', 'Asia/Calcutta'] : ['America/New_York'])
      .includes(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)));
  const todayRow = await itemText(page, todayTitle, widget);
  check(`${where}: Today lists "${todayTitle}" (due ${fixture.today}) as ${monthDay(fixture.today)}, not Overdue`,
    todayRow.includes(monthDay(fixture.today)) && !/overdue/i.test(todayRow), todayRow);
  const overdueRow = await itemText(page, overdueTitle, widget);
  check(`${where}: Today lists "${overdueTitle}" (due ${fixture.days.minus1}) as Overdue`, /overdue/i.test(overdueRow), overdueRow);
  const widgetText = (await widget.innerText()).replace(/\s+/g, ' ');
  check(`${where}: Today does not list a task due tomorrow or later`,
    [T[4], T[7], T[8], T[1]].every((title) => !widgetText.includes(title)), widgetText);
  await shot(page, `${label}-dashboard-today`);
}

/** Board cards: the same words for every viewer. */
async function boardCards(page, where, label) {
  await caption(page, `${where}: the board. Each card's due date is the same date for everyone`);
  await page.goto(tasksHref(), { waitUntil: 'domcontentloaded' });
  await page.getByText(T[1], { exact: true }).first().waitFor();
  const fixedCard = await itemText(page, T[1]);
  check(`${where}: the card for "${T[1]}" says ${monthDay(fixture.fixed)}`, fixedCard.includes(monthDay(fixture.fixed)), fixedCard);
  for (const [number, words] of [[2, /Due today/i], [5, /Due today/i], [3, /Overdue/i], [4, /Due tomorrow/i]]) {
    const card = await itemText(page, T[number]);
    check(`${where}: "${T[number]}" (due ${fixture.tasks[number].due}) says ${words.source}`, words.test(card) && !(number === 4 && /Due today/i.test(card)), card);
  }
  const plus7 = await itemText(page, T[7]);
  check(`${where}: "${T[7]}" (day+7) says ${monthDay(fixture.days.plus7)}`, plus7.includes(monthDay(fixture.days.plus7)), plus7);
  await shot(page, `${label}-board-cards`);
}

/** The Tasks page's This week filter: today through day+7. */
async function thisWeek(page, where, label) {
  await caption(page, `${where}: the Tasks page filtered to This week, today through ${monthDay(fixture.days.plus7)} (day+7)`);
  await page.goto(tasksHref('&dueDate=this_week'), { waitUntil: 'domcontentloaded' });
  await page.getByText(T[7], { exact: true }).first().waitFor();
  await page.waitForTimeout(1500);
  const text = await pageText(page);
  check(`${where}: This week shows "${T[7]}" (day+7, ${fixture.days.plus7})`, text.includes(T[7]), text.slice(0, 400));
  check(`${where}: This week shows today's "${T[2]}" and tomorrow's "${T[4]}"`, text.includes(T[2]) && text.includes(T[4]));
  check(`${where}: This week leaves out "${T[8]}" (day+8, ${fixture.days.plus8}) and the overdue "${T[3]}"`,
    !text.includes(T[8]) && !text.includes(T[3]), text.slice(0, 400));
  await shot(page, `${label}-this-week-filter`);
}

async function taskDetail(page, where, label) {
  await caption(page, `${where}: TaskDetail for "${T[1]}" shows ${monthDay(fixture.fixed, true)}`);
  await page.goto(tasksHref(`&task=${fixture.prefix}-1`), { waitUntil: 'domcontentloaded' });
  await page.getByText(monthDay(fixture.fixed, true), { exact: true }).first().waitFor();
  check(`${where}: TaskDetail shows the due date as ${monthDay(fixture.fixed, true)}`, true);
  await shot(page, `${label}-task-detail`);
}

async function tableGrouped(page, where, label) {
  await caption(page, `${where}: the table, grouped by due date: Overdue, Today, Next 7 days, Later`);
  await page.goto(tasksHref('&view=table'), { waitUntil: 'domcontentloaded' });
  await page.getByText(T[1], { exact: true }).first().waitFor();
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.locator('label', { hasText: 'Group rows' }).locator('select').selectOption('due_date');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1500);
  const groups = await page.evaluate((titles) => {
    let group = null;
    const found = {};
    for (const row of document.querySelectorAll('tbody tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length === 1) { group = row.textContent.trim(); continue; }
      for (const title of titles) if (row.textContent.includes(title)) found[title] = group;
    }
    return found;
  }, allTitles);
  const expected = [[T[2], 'Today'], [T[5], 'Today'], [T[3], 'Overdue'], [T[4], 'Next 7 days'], [T[7], 'Next 7 days'], [T[8], 'Later']];
  for (const [title, group] of expected) {
    // A group header may carry its count after the label ("Today 2").
    check(`${where}: "${title}" is grouped under ${group}`, (groups[title] ?? '').toLowerCase().startsWith(group.toLowerCase()), JSON.stringify(groups));
  }
  const inputValue = await page.getByLabel(`Due date for ${T[1]}`).first().inputValue();
  check(`${where}: the table's date for "${T[1]}" is ${fixture.fixed}`, inputValue === fixture.fixed, inputValue);
  await shot(page, `${label}-table-grouped`);
}

/** The team page's Overdue and Due soon counts, by the same date rule as the dashboard. */
async function teamCounts(page, where, label) {
  // Every task in the linked project is open: overdue is before today, due soon is today through day+7.
  const dues = Object.values(fixture.tasks).map((task) => task.due);
  const overdue = dues.filter((due) => due < fixture.today).length;
  const dueSoon = dues.filter((due) => due >= fixture.today && due <= fixture.days.plus7).length;
  await caption(page, `${where}: the team page. Overdue ${overdue} and Due soon ${dueSoon}, by the same dates as the dashboard`);
  const loaded = page.waitForResponse((response) => /\/api\/teams\/[^/]+\/dashboard$/.test(new URL(response.url()).pathname) && response.ok());
  await page.goto(`${base}/settings/teams`, { waitUntil: 'domcontentloaded' });
  const response = await loaded;
  check(`${where}: the team page asks for the counts in ${new URL(response.url()).searchParams.get('tz')}`,
    (where.includes('Kolkata') ? ['Asia/Kolkata', 'Asia/Calcutta'] : ['America/New_York'])
      .includes(new URL(response.url()).searchParams.get('tz') ?? ''), response.url());
  await page.waitForTimeout(1500);
  const metric = async (name) => {
    const labelNode = page.getByText(name, { exact: true }).first();
    await labelNode.waitFor();
    return labelNode.evaluate((node) => node.closest('div.rounded-lg')?.querySelector('div.mt-2')?.textContent?.trim() ?? null);
  };
  const shownOverdue = await metric('Overdue');
  const shownDueSoon = await metric('Due soon');
  check(`${where}: the team's Overdue count is ${overdue} (due ${fixture.days.minus1})`, shownOverdue === String(overdue), shownOverdue);
  check(`${where}: the team's Due soon count is ${dueSoon} (due ${fixture.today} through ${fixture.days.plus7}; not ${fixture.days.plus8} or ${fixture.fixed})`, shownDueSoon === String(dueSoon), shownDueSoon);
  await shot(page, `${label}-team-counts`);
}

async function calendar(page, where, label) {
  await caption(page, `${where}: the Calendar shows "${T[1]}" on ${monthDay(fixture.fixed)}`);
  await page.goto(`${base}/calendar`, { waitUntil: 'domcontentloaded' });
  // At phone width the month grid keeps a task's title in its day cell but hides it, so look in the
  // grid's day cells themselves (a cell opens with its day number) rather than at the first copy of
  // the title on the page, and wait until the grid has drawn the task.
  const days = await page.waitForFunction((title) => {
    const found = [];
    for (const cell of document.querySelectorAll('div.cursor-pointer')) {
      const day = cell.querySelector('span')?.textContent?.trim() ?? '';
      if (/^\d{1,2}$/.test(day) && cell.textContent.includes(title)) found.push(day);
    }
    return found.length ? found : null;
  }, T[1], { timeout: 20000 }).then((handle) => handle.jsonValue());
  const dayNumber = days.length === 1 ? days[0] : days.join(',');
  check(`${where}: the Calendar cell for "${T[1]}" is day ${Number(fixture.fixed.slice(8))}`, dayNumber === String(Number(fixture.fixed.slice(8))), dayNumber);
  await shot(page, `${label}-calendar`);
}

let failed = null;
try {
  // The dev server compiles each page on first visit; visit each once, unrecorded.
  {
    const context = await browser.newContext({ viewport: DESKTOP, timezoneId: 'UTC', locale: 'en-US' });
    const page = await context.newPage();
    await signIn(page, fixture.viewers.newYork.email);
    for (const url of [`${base}/dashboard`, `${base}/settings/teams`, tasksHref(), tasksHref('&view=table'), tasksHref('&dueDate=this_week'), `${base}/calendar`, tasksHref(`&task=${fixture.prefix}-1`)]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(5000);
    }
    await context.close();
  }

  const { newYork, india } = fixture.viewers;
  await journey('new-york', { viewer: newYork }, async (page, where) => {
    await caption(page, `${where} signs in. Both viewers are on ${monthDay(fixture.today, true)}`);
    await signIn(page, newYork.email);
    await dashboardToday(page, where, { todayTitle: T[2], overdueTitle: T[3], label: 'new-york' });
    await boardCards(page, where, 'new-york');
    await thisWeek(page, where, 'new-york');
    await taskDetail(page, where, 'new-york');
    await tableGrouped(page, where, 'new-york');
    await calendar(page, where, 'new-york');
    await teamCounts(page, where, 'new-york');
  });
  await journey('india', { viewer: india, theme: 'dark' }, async (page, where) => {
    await caption(page, `${where} signs in, in dark mode. Same date: ${monthDay(fixture.today, true)}`);
    await signIn(page, india.email);
    await dashboardToday(page, where, { todayTitle: T[5], overdueTitle: T[6], label: 'india' });
    await boardCards(page, where, 'india');
    await thisWeek(page, where, 'india');
    await taskDetail(page, where, 'india');
    await tableGrouped(page, where, 'india');
    await calendar(page, where, 'india');
  });
  await journey('new-york-phone', { viewer: newYork, phone: true }, async (page, where) => {
    await caption(page, `${where} signs in on a phone`);
    await signIn(page, newYork.email);
    await dashboardToday(page, where, { todayTitle: T[2], overdueTitle: T[3], label: 'new-york-phone' });
    await boardCards(page, where, 'new-york-phone');
    await thisWeek(page, where, 'new-york-phone');
    await taskDetail(page, where, 'new-york-phone');
    await calendar(page, where, 'new-york-phone');
  });
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    today: fixture.today, fixed: fixture.fixed, days: fixture.days,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Due-date evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
