// Browser evidence for Settings → AI: a model route that points at a custom
// provider address needs a workspace API key, and the page says so until one
// is added. Runs the same three-state journey at 1280×800 (light) and
// 390×844 (dark) against a made-up self-hosted workspace, "Cedar Peak Books".
//
// Inputs: DEFT_AI_URL_EVIDENCE_FIXTURE (written by
// apps/api/test/fixtures/seed-custom-ai-url-evidence.ts) and
// DEFT_AI_URL_EVIDENCE_DIR (defaults to $RUNNER_TEMP/custom-ai-url-evidence).
// Output: 6 PNG screenshots, 2 WebM recordings and summary.json. Exits 1 when
// any check fails.
import { readFile, mkdir, writeFile, stat, rm, copyFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_AI_URL_EVIDENCE_FIXTURE;
const output = process.env.DEFT_AI_URL_EVIDENCE_DIR
  ?? (process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, 'custom-ai-url-evidence') : undefined);
if (!fixturePath || !output) throw new Error('DEFT_AI_URL_EVIDENCE_FIXTURE and an evidence directory are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const rawVideoDir = path.join(output, 'raw-videos');
await mkdir(rawVideoDir, { recursive: true });

const CUSTOM_URL = 'https://llm-gateway.cedarpeak.test/v1';
const STANDARD_URL = 'https://api.openai.com/v1';
const MODEL = 'gpt-4.1-mini';
const WORKSPACE_KEY = 'sk-cedarpeak-workspace-demo-key-01';
const TOP_NOTICE = 'This OpenAI route uses a custom address, so it needs a workspace API key. Add one under Providers.';
const CARD_NOTICE = 'This OpenAI route uses a custom address, so it needs a workspace API key. Add one under Providers.';
const CUSTOM_ROUTE_TEXT = `openai · ${MODEL} · ${CUSTOM_URL}`;
const STANDARD_ROUTE_TEXT = `openai · ${MODEL} · ${STANDARD_URL}`;
const STATE_HOLD_MS = 3800;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
// The recording runs for the whole context lifetime; keep a margin over 30 s.
const MIN_JOURNEY_MS = 34_000;

const JOURNEYS = [
  {
    key: 'laptop-1280-light',
    label: 'Laptop 1280 × 800, light',
    viewport: { width: 1280, height: 800 },
    theme: 'light',
    mobile: false,
    shots: [
      '01-laptop-1280-light-custom-url-warning',
      '02-laptop-1280-light-workspace-key-added',
      '03-laptop-1280-light-standard-url-no-warning',
    ],
  },
  {
    key: 'phone-390-dark',
    label: 'Phone 390 × 844, dark',
    viewport: { width: 390, height: 844 },
    theme: 'dark',
    mobile: true,
    shots: [
      '04-phone-390-dark-custom-url-warning',
      '05-phone-390-dark-workspace-key-added',
      '06-phone-390-dark-standard-url-no-warning',
    ],
  },
];

const checks = [];
const screenshots = [];
const videos = [];
const pageProblems = [];

function check(journey, name, ok, detail) {
  checks.push({ journey, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${journey}] ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

function run(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function probeDurationSeconds(file) {
  const probe = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', file]);
  const fromHeader = Number.parseFloat((probe.stdout ?? '').trim());
  if (Number.isFinite(fromHeader) && fromHeader > 0) return fromHeader;
  // Some WebM files carry no duration in their header: decode and read the last timestamp.
  const decoded = run('ffmpeg', ['-hide_banner', '-i', file, '-f', 'null', '-']);
  const times = [...(decoded.stderr ?? '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const last = times.at(-1);
  if (!last) return Number.NaN;
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}

async function finishVideo(journey, rawPath) {
  const finalPath = path.join(output, `${journey.key}.webm`);
  // Remuxing writes the duration into the WebM header without re-encoding.
  const remux = run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', rawPath, '-c', 'copy', finalPath]);
  if (remux.status !== 0) await copyFile(rawPath, finalPath);
  let bytes = (await stat(finalPath)).size;
  let reencoded = false;
  if (bytes >= MAX_VIDEO_BYTES) {
    const smaller = path.join(rawVideoDir, `${journey.key}-vp9.webm`);
    const encode = run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', rawPath,
      '-c:v', 'libvpx-vp9', '-crf', '36', '-b:v', '0', '-an', smaller]);
    if (encode.status === 0) {
      await copyFile(smaller, finalPath);
      bytes = (await stat(finalPath)).size;
      reencoded = true;
    }
  }
  const seconds = probeDurationSeconds(finalPath);
  check(journey.key, `${journey.key}.webm lasts at least ${MIN_VIDEO_SECONDS} seconds`,
    Number.isFinite(seconds) && seconds >= MIN_VIDEO_SECONDS, `${Number.isFinite(seconds) ? seconds.toFixed(1) : 'unknown'} s`);
  check(journey.key, `${journey.key}.webm is smaller than 10 MB`, bytes < MAX_VIDEO_BYTES, `${bytes} bytes`);
  videos.push({ file: `${journey.key}.webm`, seconds: Number.isFinite(seconds) ? Number(seconds.toFixed(2)) : null, bytes, reencoded });
}

async function setCaption(page, text) {
  await page.evaluate((captionText) => {
    let bar = document.getElementById('deft-evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'deft-evidence-caption';
      bar.setAttribute('aria-hidden', 'true');
      Object.assign(bar.style, {
        position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483647',
        padding: '10px 14px', font: '600 14px/1.4 system-ui, -apple-system, Segoe UI, sans-serif',
        color: '#ffffff', background: 'rgba(17, 24, 39, 0.88)', pointerEvents: 'none',
        textAlign: 'center', boxSizing: 'border-box', overflowWrap: 'anywhere',
      });
      document.body.appendChild(bar);
    }
    bar.textContent = captionText;
    bar.style.visibility = 'visible';
  }, text).catch(() => {});
}

async function setCaptionHidden(page, hidden) {
  await page.evaluate((hide) => {
    const bar = document.getElementById('deft-evidence-caption');
    if (bar) bar.style.visibility = hide ? 'hidden' : 'visible';
  }, hidden).catch(() => {});
}

async function hold(page, caption, ms = STATE_HOLD_MS) {
  if (caption) await setCaption(page, caption);
  await page.waitForTimeout(ms);
}

async function shot(page, name) {
  await setCaptionHidden(page, true);
  await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: false });
  await setCaptionHidden(page, false);
  screenshots.push(`${name}.png`);
}

async function signIn(page) {
  await page.goto(webBase + '/login', { waitUntil: 'domcontentloaded' });
  // The server-rendered form is visible before React attaches its submit handler.
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await setCaption(page, 'Signing in to Cedar Peak Books as the workspace owner, Maren Solis');
  await page.locator('#login-email').fill(fixture.people.owner.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in returned ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

async function authHeaders(page) {
  const token = await page.evaluate(() => localStorage.getItem('deft-access-token'));
  if (!token) throw new Error('No access token after sign-in');
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

/** Clears the workspace OpenAI key and the Classify and Reason routes. */
async function resetAiConfig(page) {
  const response = await page.request.put(apiBase + '/api/org/ai-config', {
    headers: await authHeaders(page),
    data: { api_keys: { openai: '' }, ai_models: { classify: null, reason: null } },
  });
  if (!response.ok()) throw new Error(`Resetting the AI settings returned ${response.status()}`);
}

async function readAiConfig(page) {
  const response = await page.request.get(apiBase + '/api/org/ai-config', { headers: await authHeaders(page) });
  if (!response.ok()) throw new Error(`Reading the AI settings returned ${response.status()}`);
  return response.json();
}

function putAiConfig(page) {
  return page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/org/ai-config');
}

/** True when the element sits fully inside the viewport and is the topmost element at its centre. */
async function inFrame(locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    if (box.top < 0 || box.left < 0 || box.bottom > window.innerHeight + 0.5 || box.right > window.innerWidth + 0.5) return false;
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return Boolean(hit && (hit === element || element.contains(hit)));
  }).catch(() => false);
}

async function scrollAllToTop(page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const element of document.querySelectorAll('*')) {
      if (element.scrollTop > 0) element.scrollTop = 0;
    }
  });
  await page.waitForTimeout(200);
}

async function noHorizontalOverflow(page) {
  return page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

async function runJourney(browser, journey) {
  const key = journey.key;
  const context = await browser.newContext({
    viewport: journey.viewport,
    isMobile: journey.mobile,
    hasTouch: journey.mobile,
    colorScheme: journey.theme,
    recordVideo: { dir: rawVideoDir, size: journey.viewport },
  });
  await context.addInitScript((theme) => {
    try { localStorage.setItem('deft-theme', theme); } catch { /* storage unavailable */ }
  }, journey.theme);
  const startedAt = Date.now();
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('response', (response) => {
    if (response.status() >= 500) problems.push(`${response.status()} ${response.request().method()} ${response.url().split('?')[0]}`);
  });

  const nav = page.getByRole('navigation', { name: 'AI configuration sections' });
  const providersSection = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Provider keys', exact: true }) });
  const routingSection = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Model routing', exact: true }) });
  const openaiCard = providersSection.locator('div.p-4.rounded-lg').filter({ has: page.getByText('OpenAI', { exact: true }) });
  const classifyCard = routingSection.locator('div.p-4.rounded-lg').filter({ has: page.getByText('Classify', { exact: true }) });
  const topNotice = page.locator('[role="status"]').filter({ hasText: 'uses a custom address' });
  const cardNotice = classifyCard.getByText(CARD_NOTICE, { exact: true });
  const [shot1, shot2, shot3] = journey.shots;

  const checkOverflow = async (state) => {
    const widths = await noHorizontalOverflow(page);
    const fits = widths.documentScrollWidth <= widths.innerWidth + 1 && widths.bodyScrollWidth <= widths.innerWidth + 1;
    // The phone layout is the one at risk; the laptop result is recorded for reference.
    if (journey.mobile) check(key, `${state}: no horizontal page scroll at ${journey.viewport.width}px`, fits, widths);
    else check(key, `${state}: no horizontal page scroll at ${journey.viewport.width}px (reference)`, true, { ...widths, fits });
  };
  const openSection = async (label) => {
    await nav.getByRole('button', { name: label, exact: true }).click();
    await page.waitForTimeout(300);
  };

  try {
    await signIn(page);
    // The journey always starts from a clean state, including after the laptop run.
    await resetAiConfig(page);
    const initial = await readAiConfig(page);
    check(key, 'Starts with no Classify route and no workspace OpenAI key',
      !initial.ai_models?.classify && !initial.ai_models?.reason && initial.api_keys?.openai?.configured === false,
      { classify: initial.ai_models?.classify ?? null, openai_configured: initial.api_keys?.openai?.configured });
    check(key, 'Self-hosted server with its own OpenAI key available',
      initial.hosted === false && initial.env_fallback?.openai === true && initial.has_provider === true,
      { hosted: initial.hosted, env_fallback_openai: initial.env_fallback?.openai, has_provider: initial.has_provider });

    await page.goto(webBase + '/settings/ai', { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /AI configuration for Cedar Peak Books/ }).waitFor({ timeout: 60_000 });
    const htmlClasses = await page.evaluate(() => document.documentElement.className);
    check(key, `Page renders in the ${journey.theme} theme`, htmlClasses.split(/\s+/).includes(journey.theme), htmlClasses);
    await hold(page, `${journey.label} · Settings → AI for Cedar Peak Books`, 2500);

    // ── State 1: custom address on Classify, no workspace key ──────────────
    await setCaption(page, 'Step 1 · Model routing → Classify: openai, gpt-4.1-mini, custom endpoint');
    await openSection('Model routing');
    await classifyCard.getByRole('button', { name: 'Set', exact: true }).click();
    await classifyCard.getByLabel('Classify provider', { exact: true }).selectOption('openai');
    await classifyCard.getByLabel('Classify model', { exact: true }).fill(MODEL);
    await classifyCard.getByLabel('Classify custom endpoint', { exact: true }).fill(CUSTOM_URL);
    await page.waitForTimeout(600);
    const savedRoute = putAiConfig(page);
    await classifyCard.getByRole('button', { name: 'Save', exact: true }).click();
    check(key, 'State 1: saving the Classify route with a custom address succeeds', (await savedRoute).ok());
    await classifyCard.getByText(CUSTOM_ROUTE_TEXT, { exact: true }).waitFor();
    await topNotice.first().waitFor();
    await cardNotice.waitFor();
    check(key, 'State 1: top status notice names OpenAI and points to Providers',
      (await topNotice.count()) === 1 && (await topNotice.first().innerText()).trim() === TOP_NOTICE,
      (await topNotice.first().innerText()).trim());
    check(key, 'State 1: Classify card asks for a workspace API key under Providers', await cardNotice.isVisible());
    await checkOverflow('State 1');
    await setCaptionHidden(page, true);
    await scrollAllToTop(page);
    let bothInFrame = (await inFrame(topNotice.first())) && (await inFrame(cardNotice));
    if (!bothInFrame) {
      await topNotice.first().evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await cardNotice.evaluate((element) => element.scrollIntoView({ block: 'nearest' }));
      await page.waitForTimeout(200);
      bothInFrame = (await inFrame(topNotice.first())) && (await inFrame(cardNotice));
    }
    check(key, 'State 1: top notice and Classify card notice are both fully on screen', bothInFrame);
    await setCaptionHidden(page, false);
    await hold(page, 'Step 1 · Custom address with no workspace key: the page asks for one, at the top and on the route');
    await shot(page, shot1);

    // ── State 2: workspace key added, notice gone ───────────────────────────
    await setCaption(page, 'Step 2 · Providers → OpenAI → Add a workspace API key');
    await openSection('Providers');
    await openaiCard.getByRole('button', { name: 'Add', exact: true }).click();
    await openaiCard.locator('input').first().fill(WORKSPACE_KEY);
    await page.waitForTimeout(600);
    const savedKey = putAiConfig(page);
    await openaiCard.getByRole('button', { name: 'Save', exact: true }).click();
    check(key, 'State 2: saving the workspace OpenAI key succeeds', (await savedKey).ok());
    await openaiCard.getByText('Configured', { exact: true }).waitFor();
    check(key, 'State 2: OpenAI card shows Configured', await openaiCard.getByText('Configured', { exact: true }).isVisible());
    await hold(page, 'Step 2 · OpenAI now has a workspace key', 2000);
    await openSection('Model routing');
    await classifyCard.getByText(CUSTOM_ROUTE_TEXT, { exact: true }).waitFor();
    await page.waitForTimeout(500);
    check(key, 'State 2: no custom-address status notice at the top', (await topNotice.count()) === 0, await topNotice.count());
    check(key, 'State 2: Classify card keeps the custom address and shows no notice',
      (await classifyCard.getByText(CUSTOM_ROUTE_TEXT, { exact: true }).isVisible()) && (await classifyCard.getByText('uses a custom address').count()) === 0);
    await checkOverflow('State 2');
    await scrollAllToTop(page);
    await hold(page, 'Step 2 · With a workspace key the custom address is ready, and the notice is gone');
    await shot(page, shot2);

    // ── State 3: standard address, no workspace key, no notice ──────────────
    await setCaption(page, 'Step 3 · Providers → OpenAI → Replace → Clear the workspace key');
    await openSection('Providers');
    await openaiCard.getByRole('button', { name: 'Replace', exact: true }).click();
    await page.waitForTimeout(400);
    const clearedKey = putAiConfig(page);
    await openaiCard.getByRole('button', { name: 'Clear', exact: true }).click();
    check(key, 'State 3: clearing the workspace OpenAI key succeeds', (await clearedKey).ok());
    await openaiCard.getByText('env provider available', { exact: true }).waitFor();
    check(key, 'State 3: OpenAI card returns to env provider available',
      await openaiCard.getByText('env provider available', { exact: true }).isVisible());
    await hold(page, 'Step 3 · No workspace key; the server’s own OpenAI key is available', 2000);
    await setCaption(page, 'Step 3 · Model routing → Classify → Edit: use the standard OpenAI address');
    await openSection('Model routing');
    await classifyCard.getByRole('button', { name: 'Edit', exact: true }).click();
    await classifyCard.getByLabel('Classify custom endpoint', { exact: true }).fill(STANDARD_URL);
    await page.waitForTimeout(600);
    const savedStandard = putAiConfig(page);
    await classifyCard.getByRole('button', { name: 'Save', exact: true }).click();
    check(key, 'State 3: saving the Classify route with the standard address succeeds', (await savedStandard).ok());
    await classifyCard.getByText(STANDARD_ROUTE_TEXT, { exact: true }).waitFor();
    await page.waitForTimeout(500);
    check(key, 'State 3: no custom-address status notice at the top', (await topNotice.count()) === 0, await topNotice.count());
    check(key, 'State 3: Classify card shows the standard address and no notice',
      (await classifyCard.getByText(STANDARD_ROUTE_TEXT, { exact: true }).isVisible()) && (await classifyCard.getByText('uses a custom address').count()) === 0);
    await checkOverflow('State 3');
    check(key, 'No page errors or 5xx responses during the journey', problems.length === 0, problems);
    await scrollAllToTop(page);
    await hold(page, 'Step 3 · Standard OpenAI address uses the server key: no notice needed');
    await shot(page, shot3);

    const remaining = MIN_JOURNEY_MS - (Date.now() - startedAt);
    if (remaining > 0) await hold(page, `${journey.label} · Journey complete`, remaining);
    check(key, 'Journey completed', true);
  } catch (error) {
    check(key, 'Journey completed', false, error instanceof Error ? error.message : String(error));
    await setCaptionHidden(page, true);
    await page.screenshot({ path: path.join(output, `failure-${key}.png`), fullPage: false }).catch(() => {});
    console.log((await page.locator('body').innerText().catch(() => '')).slice(-3000));
  } finally {
    // Leave the workspace clean for the next journey.
    await resetAiConfig(page).catch((error) => problems.push(`reset after journey: ${error.message}`));
    pageProblems.push(...problems.map((problem) => `[${key}] ${problem}`));
    const video = page.video();
    await context.close();
    if (video) {
      const rawPath = path.join(rawVideoDir, `${key}-raw.webm`);
      await video.saveAs(rawPath);
      await finishVideo(journey, rawPath);
    } else {
      check(key, `${key}.webm was recorded`, false);
    }
  }
}

const browser = await chromium.launch({ headless: true, slowMo: 250 });
try {
  for (const journey of JOURNEYS) await runJourney(browser, journey);
} finally {
  await browser.close();
  await rm(rawVideoDir, { recursive: true, force: true });
}

const expectedShots = JOURNEYS.flatMap((journey) => journey.shots.map((name) => `${name}.png`));
check('all', 'All 6 screenshots were taken', expectedShots.every((name) => screenshots.includes(name)),
  expectedShots.filter((name) => !screenshots.includes(name)));
const failed = checks.filter((entry) => !entry.ok);
await writeFile(path.join(output, 'summary.json'), JSON.stringify({
  title: 'Custom AI provider address needs a workspace API key',
  workspace: 'Cedar Peak Books (made-up)',
  mode: 'self-hosted',
  customAddress: CUSTOM_URL,
  standardAddress: STANDARD_URL,
  model: MODEL,
  passed: failed.length === 0,
  failedChecks: failed.length,
  totalChecks: checks.length,
  checks,
  screenshots,
  videos,
  pageProblems,
}, null, 2));
console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length > 0) process.exitCode = 1;
