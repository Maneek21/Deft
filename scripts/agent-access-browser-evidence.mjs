// Browser evidence for #824: the access setting "Post messages only" for an AI
// employee. In Larkspur Freight, Nadia Brook (owner) opens Release Scribe's
// "What this employee can do" page, switches it from "Everything its trust
// level allows" to "Post messages only" with #release-notes ticked, saves,
// and reloads. Through the real API in the same run, with Release Scribe's
// own MCP key: with the setting OFF a task_create works; with it ON a
// send_message to #release-notes works and a task_create gets 403 forbidden;
// switched back OFF, task_create works again. Runs on GitHub Actions only,
// against a made-up workspace
// (apps/api/test/fixtures/seed-agent-access-evidence.ts).
//
// One captioned video (desktop, light) plus unrecorded shots: the access page
// OFF and ON, the create page's new option, the access page at 390 px and in
// dark theme. Every screenshot is taken only after what it shows has been
// checked; the database is checked too. summary.json lists each check and
// each API result; the process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_AGENT_ACCESS_FIXTURE_PATH;
const output = process.env.DEFT_AGENT_ACCESS_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { nadia, employee, channels, project } = fixture;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const MARKER = 'deft:post-messages-only';
const EVERYTHING = /^Everything its trust level allows/;
const POST_ONLY = /^Post messages only/;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const apiResults = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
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

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP, theme = 'light' } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', colorScheme: theme,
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
      // Hold on the last real screen so the video reaches the minimum length.
      const shortBy = (VIDEO_MIN_SECONDS + 2) * 1000 - (Date.now() - startedAt);
      if (shortBy > 0) await page.waitForTimeout(shortBy);
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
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

// ---------- Database ----------
async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
const employeeRow = async () => (await query('SELECT disabled_tools, space_ids FROM agent_employees WHERE id=$1', [employee.id]))[0];
const tasksTitled = async (title) => query('SELECT id FROM tasks WHERE org_id=$1 AND title=$2', [fixture.orgId, title]);
const postsBy = async (spaceId, content) => query('SELECT id FROM messages WHERE space_id=$1 AND user_id=$2 AND content=$3', [spaceId, employee.userId, content]);

// ---------- The employee's MCP calls (as apps/api/test/employee-post-messages-only-db.test.ts makes them) ----------
async function mcpCall(label, tool, args) {
  const response = await fetch(`${apiBase}/api/mcp/v1/tools/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${employee.mcpToken}` },
    body: JSON.stringify({ name: tool, arguments: { caller_employee_slug: employee.slug, ...args } }),
  });
  const body = await response.json().catch(() => null);
  const text = typeof body?.content?.[0]?.text === 'string' ? body.content[0].text : null;
  const result = {
    status: response.status,
    isError: body?.isError === true,
    code: body?.error?.code ?? null,
    message: body?.error?.message ?? text,
  };
  apiResults.push({ call: label, tool, status: result.status, isError: result.isError, code: result.code, message: String(result.message ?? '').slice(0, 300) });
  console.log('API', label, JSON.stringify(apiResults.at(-1)));
  return result;
}
const describe = (result) => `HTTP ${result.status}, isError ${result.isError}${result.code ? `, code ${result.code}` : ''}${result.message ? `: ${String(result.message).slice(0, 160)}` : ''}`;

async function taskCreateWorks(label) {
  const title = `Draft the spring timetable notice (${label})`;
  const result = await mcpCall(`task_create, setting ${label}`, 'task_create', { title, project_id: project.id });
  const made = await tasksTitled(title);
  check(`Setting ${label}: Release Scribe's task_create over MCP works (old behaviour)`,
    result.status === 200 && !result.isError && made.length === 1, `${describe(result)}; tasks with that title: ${made.length}`);
}

// ---------- The access page ----------
const accessHref = `${base}/settings/agent-employees/${encodeURIComponent(employee.id)}/access`;
const createHref = `${base}/settings/agent-employees/create`;
const chatHref = `${base}/chat?space=${encodeURIComponent(channels.releaseNotes.id)}`;
const radio = (page, name) => page.getByRole('radio', { name });
const channelBox = (page, channel) => page.getByRole('checkbox', { name: channel.name, exact: true });

async function openAccessPage(page) {
  await page.goto(accessHref, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: /What this employee can do/ }).waitFor();
  await radio(page, EVERYTHING).waitFor();
}

async function save(page) {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'PUT' && new URL(candidate.url()).pathname === `/api/agent-employees/${employee.id}`),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  await page.getByText('Saved.', { exact: true }).waitFor();
  return response.status();
}

let failed = null;
try {
  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, nadia);
    for (const url of [accessHref, createHref, chatHref]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  // OFF: today's tools. The page shows it, and a non-post write works.
  await journey('access-off', { video: false }, async (page) => {
    await signIn(page, nadia);
    await openAccessPage(page);
    check('The access page names the employee', (await pageText(page)).includes(employee.name));
    check('OFF: "Everything its trust level allows" is chosen', await radio(page, EVERYTHING).isChecked());
    check('OFF: "Post messages only" is not chosen', !(await radio(page, POST_ONLY).isChecked()));
    const row = await employeeRow();
    check('OFF: the database has no access marker for Release Scribe', !(row.disabled_tools ?? []).includes(MARKER), JSON.stringify(row));
    await shot(page, 'access-page-off');
  });
  await taskCreateWorks('OFF');

  // ON: the recorded journey.
  const postText = 'Release 4.2 notes are ready for review in this channel.';
  await journey('access-setting-on', {}, async (page) => {
    await caption(page, `${nadia.name}, owner of ${fixture.orgName}, opens the access settings of the AI employee ${employee.name}.`);
    await signIn(page, nadia);
    await openAccessPage(page);
    check('Before the change: "Everything its trust level allows" is chosen', await radio(page, EVERYTHING).isChecked());

    await caption(page, `She chooses "Post messages only" and ticks #${channels.releaseNotes.name}, the one channel it may post in.`);
    await radio(page, POST_ONLY).check();
    await page.getByText('Channels it may post in').waitFor();
    await channelBox(page, channels.releaseNotes).check();
    check(`The channel list offers #${channels.releaseNotes.name}, #${channels.general.name} and the private #${channels.leadership.name}`,
      await channelBox(page, channels.releaseNotes).isVisible() && await channelBox(page, channels.general).isVisible()
      && await page.getByRole('checkbox', { name: new RegExp(`${channels.leadership.name}$`) }).isVisible());

    await caption(page, 'She saves.');
    const status = await save(page);
    check('Save is accepted (PUT 200) and the page says "Saved."', status === 200, `PUT ${status}`);
    const row = await employeeRow();
    check(`The database keeps the setting: the access marker, with #${channels.releaseNotes.name} as its only channel`,
      JSON.stringify(row.disabled_tools) === JSON.stringify([MARKER]) && JSON.stringify(row.space_ids) === JSON.stringify([channels.releaseNotes.id]),
      JSON.stringify(row));

    await caption(page, `After a reload the page still shows "Post messages only" with #${channels.releaseNotes.name} ticked.`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await radio(page, POST_ONLY).waitFor();
    check('After a reload "Post messages only" is still chosen', await radio(page, POST_ONLY).isChecked());
    await channelBox(page, channels.releaseNotes).waitFor();
    check(`After a reload #${channels.releaseNotes.name} is ticked and #${channels.general.name} is not`,
      await channelBox(page, channels.releaseNotes).isChecked() && !(await channelBox(page, channels.general).isChecked()));
    await shot(page, 'access-page-on-after-reload');

    await caption(page, `${employee.name} posts in #${channels.releaseNotes.name} with its MCP key (send_message): allowed.`);
    const posted = await mcpCall('send_message, setting ON', 'send_message', { target: { space_id: channels.releaseNotes.id }, content: postText });
    const rows = await postsBy(channels.releaseNotes.id, postText);
    check(`Setting ON: send_message to #${channels.releaseNotes.name} works and the message is stored`,
      posted.status === 200 && !posted.isError && rows.length === 1, `${describe(posted)}; stored: ${rows.length}`);

    await caption(page, `It tries to create a task over MCP (task_create): refused, 403 "forbidden". No task is made.`);
    const title = 'Draft the spring timetable notice (ON)';
    const refused = await mcpCall('task_create, setting ON', 'task_create', { title, project_id: project.id });
    const made = await tasksTitled(title);
    check('Setting ON: task_create over MCP is refused with 403 and code "forbidden"',
      refused.status === 403 && refused.code === 'forbidden' && /disabled for this agent employee/.test(String(refused.message)),
      describe(refused));
    check('Setting ON: the refused task_create made no task', made.length === 0, `tasks with that title: ${made.length}`);

    await caption(page, `The post is in #${channels.releaseNotes.name}.`);
    await page.goto(chatHref, { waitUntil: 'domcontentloaded' });
    await page.getByText(postText).first().waitFor();
    check(`#${channels.releaseNotes.name} shows ${employee.name}'s post`, (await pageText(page)).includes(postText));
    await shot(page, 'release-notes-post-from-employee');
  });

  // The access page in dark theme (unrecorded).
  await journey('dark', { video: false, theme: 'dark' }, async (page) => {
    await signIn(page, nadia);
    await openAccessPage(page);
    await radio(page, POST_ONLY).waitFor();
    const dark = await page.evaluate(() => ({ dark: document.documentElement.classList.contains('dark'), background: getComputedStyle(document.body).backgroundColor }));
    check('Dark theme: the page is in dark mode', dark.dark, JSON.stringify(dark));
    check('Dark theme: "Post messages only" is chosen', await radio(page, POST_ONLY).isChecked());
    await shot(page, 'access-page-dark');
  });

  // The access page at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE }, async (page) => {
    await signIn(page, nadia);
    await openAccessPage(page);
    const option = radio(page, POST_ONLY);
    await option.scrollIntoViewIfNeeded();
    const box = await option.boundingBox();
    check('Phone (390 px): the "Post messages only" choice is on screen', Boolean(box && box.x >= 0 && box.x + box.width <= PHONE.width + 1), JSON.stringify(box));
    check('Phone (390 px): "Post messages only" is chosen', await option.isChecked());
    const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    check('Phone (390 px): the page does not scroll sideways', widths.scrollWidth <= widths.innerWidth + 1, JSON.stringify(widths));
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, 'access-page-phone-390');
  });

  // The create page's new option (unrecorded; nothing is created).
  await journey('create', { video: false }, async (page) => {
    await signIn(page, nadia);
    await page.goto(createHref, { waitUntil: 'domcontentloaded' });
    const option = page.getByRole('checkbox', { name: POST_ONLY });
    await option.waitFor();
    check('Create page: "Post messages only" is offered and off by default', !(await option.isChecked()));
    await option.check();
    await page.getByText('Channels it may post in').waitFor();
    await channelBox(page, channels.releaseNotes).waitFor();
    check(`Create page: ticking it shows the channel list with #${channels.releaseNotes.name}`, await channelBox(page, channels.releaseNotes).isVisible());
    await option.scrollIntoViewIfNeeded();
    await shot(page, 'create-page-post-messages-only');
  });

  // Back to OFF: today's tools return (unrecorded).
  await journey('access-off-again', { video: false }, async (page) => {
    await signIn(page, nadia);
    await openAccessPage(page);
    await radio(page, EVERYTHING).check();
    const status = await save(page);
    check('Switching back to "Everything its trust level allows" is saved (PUT 200)', status === 200, `PUT ${status}`);
    const row = await employeeRow();
    check('The database drops the access marker', !(row.disabled_tools ?? []).includes(MARKER), JSON.stringify(row));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await radio(page, EVERYTHING).waitFor();
    check('After a reload "Everything its trust level allows" is chosen', await radio(page, EVERYTHING).isChecked());
    await shot(page, 'access-page-off-again');
  });
  await taskCreateWorks('OFF again');

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 824,
    total: checks.length,
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    screenshots, videos, errors, apiResults, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Agent access evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
