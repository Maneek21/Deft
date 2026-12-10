// Evidence pack for #798: if formatting one chat message fails, that message shows as plain text and the rest of
// the chat keeps working. CI only (see .github/workflows/chat-format-evidence.yml).
//
//   Part A  the real app (real API, disposable database, made-up people): a channel and a thread of ordinary
//           messages (bold, a list, a link, a mention, a code block) at 1280 light and 390 dark, recorded. This shows
//           normal messages render exactly as before, with no plain-text fallback anywhere.
//   Part B  the mounted harness from the committed test (native-mention-markdown-fallback-mounted.test.ts): the real
//           NativeMentionMarkdown with the same stand-in for remark-gfm, which makes formatting fail for one marked
//           message only. No real input is used. Three messages, the middle one marked: it shows as plain text between
//           two formatted neighbours, then it is edited and formats again. The page is styled with the app's own CSS,
//           taken from Part A's page.
//
// Writes NN-name.png screenshots, videos/*.webm, summary.json (every check, pass or fail) and failures/*.
import { readFile, mkdir, writeFile, stat, appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
const output = process.env.DEFT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH and DEFT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const web = path.resolve('apps/web');
const webRequire = createRequire(path.join(web, 'package.json'));
const { build } = webRequire('esbuild');
const HOLD_MS = 1_500;

await mkdir(path.join(output, 'videos'), { recursive: true });
await mkdir(path.join(output, 'failures'), { recursive: true });
const httpLog = path.join(output, 'http-4xx-5xx.log');
const checks = [];
const videos = [];
const pageErrors = [];
const consoleErrors = [];
let shots = 0;
let part = 'A';
let current = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

async function writeSummary() {
  const failed = checks.filter((c) => c.status === 'fail').length;
  const asserted = checks.filter((c) => c.status !== 'observed').length;
  const observed = checks.filter((c) => c.status === 'observed');
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    feature: 'chat-format-fallback-798',
    commit: process.env.DEFT_EVIDENCE_HEAD_SHA || process.env.GITHUB_SHA || null,
    featureHead: process.env.DEFT_EVIDENCE_FEATURE_SHA || null,
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    totals: { checks: asserted, passed: asserted - failed, failed, observed: observed.length },
    allPassed: failed === 0 && asserted > 0,
    // What the page actually showed for a case that is recorded, not asserted (see observe()).
    observations: observed.map((c) => ({ id: c.id, part: c.part, area: c.area, title: c.title, detail: c.detail, screenshots: c.screenshots })),
    knownLimits: [
      'Part B makes formatting fail with a stand-in for remark-gfm that throws for one marked message, exactly as the committed test does. No real input that makes formatting fail is used anywhere.',
      'Part B runs the real NativeMentionMarkdown in a small page (React client rendering), not inside the chat screen, so the stand-in can be used. Its styles are the app\'s own CSS taken from Part A.',
      'The seeded messages are plain markdown text, as an agent or integration posts them; messages typed in the editor are HTML and take a different, unchanged path.',
    ],
    checks, videos, pageErrors, consoleErrors,
  }, null, 2));
}

const paintCaption = ({ text, small }) => {
  let bar = document.getElementById('evidence-caption');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'evidence-caption';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = 'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:2147483647;max-width:92vw;'
      + 'padding:8px 16px;border-radius:10px;background:rgba(17,24,39,.94);color:#fff;pointer-events:none;text-align:center;'
      + 'font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-weight:600;line-height:1.3;box-shadow:0 4px 14px rgba(0,0,0,.35)';
    document.body.appendChild(bar);
  }
  bar.style.fontSize = small ? '12px' : '16px';
  bar.style.visibility = 'visible';
  bar.textContent = text;
};
const showCaption = (page, shown) => page.evaluate((visible) => {
  const bar = document.getElementById('evidence-caption');
  if (bar) bar.style.visibility = visible ? 'visible' : 'hidden';
}, shown).catch(() => {});

async function shot(handle, name) {
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${name}.png`;
  await sleep(800);
  await showCaption(handle.page, false);
  await handle.page.screenshot({ path: path.join(output, file), fullPage: false });
  await showCaption(handle.page, true);
  current?.screenshots.push(file);
  return file;
}

/** One asserted step. Records pass or fail and never throws. */
async function check(area, title, handle, run) {
  const entry = { id: checks.length + 1, part, area, title, status: 'pass', screenshots: [] };
  current = entry;
  const started = Date.now();
  try {
    handle.step += 1;
    await handle.page.evaluate(paintCaption, { text: `${handle.label} · ${handle.step}. ${title}`, small: handle.phone }).catch(() => {});
    const detail = await run();
    if (typeof detail === 'string' && detail) entry.detail = detail;
    await sleep(HOLD_MS);
  } catch (error) {
    entry.status = 'fail';
    entry.error = String(error?.message ?? error).slice(0, 1500);
    const stem = path.join(output, 'failures', `${String(entry.id).padStart(2, '0')}-${slug(title)}`);
    try {
      await handle.page.screenshot({ path: `${stem}.png`, fullPage: true });
      const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '[no body text]');
      await writeFile(`${stem}.txt`, `URL: ${handle.page.url()}\nERROR: ${entry.error}\n\n${text.slice(0, 8_000)}`);
    } catch { /* the failure itself is already recorded */ }
  }
  entry.ms = Date.now() - started;
  current = null;
  checks.push(entry);
  await writeSummary();
  console.log(`${entry.status === 'pass' ? 'PASS' : 'FAIL'} [${part}/${area}] ${title}${entry.error ? ` :: ${entry.error.split('\n')[0]}` : ''}`);
  return entry.status === 'pass';
}

/**
 * A case recorded as it is, not asserted: `run` returns { as: 'pass' | 'observed', detail }. 'observed' means the
 * page did something other than the hoped-for result; it is listed under observations, with what it showed, and
 * does not fail the pack. An error thrown inside `run` is still a failure.
 */
async function observe(area, title, handle, run) {
  let outcome = null;
  const ok = await check(area, title, handle, async () => { outcome = await run(); return outcome.detail; });
  if (ok && outcome?.as === 'observed') {
    const entry = checks[checks.length - 1];
    entry.status = 'observed';
    await writeSummary();
    console.log(`OBSERVED [${part}/${area}] ${title} :: ${outcome.detail}`);
  }
}

const browser = await chromium.launch({ headless: true, slowMo: 150 });

async function openContext(name, { phone, theme }) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({
    viewport,
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    recordVideo: { dir: path.join(output, 'videos-raw', name), size: phone ? viewport : { width: 1280, height: 800 } },
    colorScheme: theme,
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage unavailable */ } }, theme);
  context.setDefaultTimeout(20_000);
  context.setDefaultNavigationTimeout(150_000);
  const page = await context.newPage();
  const handle = { name, label: `${phone ? '390' : '1280'} ${theme}`, context, page, phone, step: 0, openedAt: Date.now() };
  page.on('pageerror', (error) => pageErrors.push({ context: name, part, message: String(error.message).slice(0, 400) }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text().replace(/\s+/g, ' ').slice(0, 400);
    const known = consoleErrors.find((e) => e.context === name && e.text === text);
    if (known) known.count += 1; else consoleErrors.push({ part, context: name, text, count: 1 });
  });
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const line = `${part} ${name} HTTP ${response.status()} ${response.request().method()} ${response.url().split('?')[0]}\n`;
    await appendFile(httpLog, line).catch(() => {});
    if (response.status() >= 500) pageErrors.push({ context: name, part, message: line.trim() });
  });
  return handle;
}

async function closeContext(handle) {
  const recording = handle.page.video();
  const seconds = Math.round((Date.now() - handle.openedAt) / 100) / 10;
  await handle.context.close().catch(() => {});
  if (!recording) return;
  const file = path.join('videos', `${handle.name}.webm`);
  try {
    await recording.saveAs(path.join(output, file));
    const { size } = await stat(path.join(output, file));
    videos.push({ file, part, steps: handle.step, megabytes: Math.round(size / 104_857.6) / 10, seconds });
  } catch (error) {
    videos.push({ file, part, error: String(error?.message ?? error).slice(0, 200) });
  }
}

// ---- Part A: the real app ---------------------------------------------------------------------------------------
const visible = (locator) => locator.filter({ visible: true }).first();
const messageWith = (page, text) => visible(page.locator('.message-content').filter({ hasText: text }));

/**
 * A mention of the document "Spring menu" (the mention kind added in 165), in a channel or a thread:
 *   editorText  a message as the editor writes it (HTML with a reference span): asserted to show a chip linking to
 *               the document, with its title, and no raw markup;
 *   agentText   a message as an agent writes it (plain markdown with a [[deft:document:…]] token), which is the path
 *               NativeMentionMarkdown formats: recorded as it is (a chip passes; anything else is an observation).
 */
async function documentMentions(handle, area, editorText, agentText) {
  const { page } = handle;
  const href = `/d/${fixture.documentId}`;
  await check(area, 'A document mention written in the editor shows as a chip with the document\'s title', handle, async () => {
    const message = messageWith(page, editorText);
    await message.waitFor({ timeout: 60_000 });
    const chip = message.locator(`a[href="${href}"]`);
    await chip.waitFor({ timeout: 30_000 });
    const deadline = Date.now() + 30_000; // the chip shows its title once the reference has loaded
    while ((await chip.innerText()).trim() !== fixture.documentTitle && Date.now() < deadline) await sleep(250);
    assert.equal((await chip.innerText()).trim(), fixture.documentTitle);
    const text = await message.innerText();
    assert.ok(!text.includes('[[deft:') && !text.includes('@Document') && !text.includes('data-deft-ref'), `raw markup shown: ${text}`);
    await message.scrollIntoViewIfNeeded();
    await shot(handle, `${handle.name}-${area}-document-mention-editor`);
  });
  await observe(area, 'A document mention in an agent\'s plain-markdown message', handle, async () => {
    const message = messageWith(page, agentText);
    await message.waitFor({ timeout: 60_000 });
    await sleep(3_000); // time for a chip, if one is made, to resolve its title
    const chips = await message.locator(`a[href="${href}"]`).count();
    const text = (await message.innerText()).replace(/\s+/g, ' ').trim();
    await message.scrollIntoViewIfNeeded();
    await shot(handle, `${handle.name}-${area}-document-mention-agent`);
    if (chips > 0 && !text.includes('[[deft:')) return { as: 'pass', detail: `chip shown: ${text}` };
    return { as: 'observed', detail: `no document chip; the message reads: "${text.replace(fixture.documentId, '<document id>')}"` };
  });
}

async function partA(handle) {
  const { page } = handle;
  await check('sign-in', 'Nisha signs in', handle, async () => {
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 150_000 });
    await page.locator('#login-email').fill(fixture.owner.email);
    await page.locator('#login-password').fill(fixture.password);
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/auth/login', { timeout: 60_000 }),
      page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
    ]);
    assert(response.ok(), `sign-in answered ${response.status()}`);
    await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 150_000 });
  });
  await check('channel', 'Open #kitchen-notes', handle, async () => {
    await page.goto(`${base}/chat?space=${fixture.spaceId}`, { waitUntil: 'domcontentloaded' });
    await messageWith(page, 'Ovens are on').waitFor({ timeout: 120_000 });
  });
  await check('channel', 'Bold text is bold', handle, async () => {
    assert.equal(await messageWith(page, 'Ovens are on').locator('strong').innerText(), 'Ovens are on at 5:00');
  });
  await check('channel', 'A list shows as a list of 3 items', handle, async () => {
    const items = await messageWith(page, 'Prep list for today').locator('li').allInnerTexts();
    assert.deepEqual(items.map((t) => t.trim()), ['Proof the rye', 'Laminate the croissant dough', 'Label the allergen tubs']);
  });
  await check('channel', 'A link is a link that opens in a new tab', handle, async () => {
    const link = messageWith(page, 'new supplier').locator('a[href="https://example.com/flour-prices"]');
    assert.equal(await link.innerText(), 'spring flour price list');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  });
  await check('channel', 'A mention shows as @Priya Shah', handle, async () => {
    const text = await messageWith(page, 'proofing temperature').innerText();
    assert.ok(text.includes('@Priya Shah'), text);
    assert.ok(!text.includes('<@') && !text.includes(fixture.priya.id), `raw mention shown: ${text}`);
  });
  await check('channel', 'A code block keeps its lines and spacing', handle, async () => {
    const code = await messageWith(page, 'Oven settings we agreed').locator('pre code').innerText();
    assert.ok(code.includes('deck oven    230C  steam 12s') && code.includes('convection   190C  fan 2'), code);
  });
  await documentMentions(handle, 'channel', 'please add notes by Friday', 'prices are updated in');
  await check('channel', 'No message is shown as plain text', handle, async () => {
    assert.equal(await page.locator('[data-message-format="plain"]').count(), 0);
    await shot(handle, `${handle.name}-channel`);
  });
  await check('thread', 'Open the thread on the prep list', handle, async () => {
    const replies = visible(page.getByText(/\d+ thread repl/i));
    let how = 'clicked the thread replies link';
    try { await replies.click({ timeout: 10_000 }); } catch {
      how = 'opened by its link (?thread=)';
      await page.goto(`${base}/chat?space=${fixture.spaceId}&thread=${fixture.threadParentId}`, { waitUntil: 'domcontentloaded' });
    }
    await messageWith(page, 'Rye is').waitFor({ timeout: 60_000 });
    return how;
  });
  await check('thread', 'Thread replies keep bold, a list, inline code, a link and a mention', handle, async () => {
    assert.equal(await messageWith(page, 'Rye is').locator('strong').innerText(), 'proofing');
    const notes = messageWith(page, 'Notes for tomorrow');
    assert.equal(await notes.locator('li').count(), 2);
    assert.equal(await notes.locator('code').innerText(), 'rye flour');
    assert.equal(await notes.locator('a[href="https://example.com/cleaning-rota"]').innerText(), 'cleaning rota');
    const done = await messageWith(page, 'croissant dough is in the fridge').innerText();
    assert.ok(done.includes('@Nisha Rao') && !done.includes('<@'), done);
  });
  await documentMentions(handle, 'thread', 'Prep times are listed in', 'the rye line in');
  await check('thread', 'No message in the thread is shown as plain text', handle, async () => {
    assert.equal(await page.locator('[data-message-format="plain"]').count(), 0);
    await shot(handle, `${handle.name}-thread`);
  });
  // The app's own styles and theme, for Part B's page.
  return page.evaluate(async () => {
    const css = [];
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      try { css.push(await (await fetch(link.href)).text()); } catch { /* skipped */ }
    }
    for (const style of document.querySelectorAll('style')) css.push(style.textContent || '');
    const html = document.documentElement;
    return {
      css: css.join('\n'),
      htmlAttrs: Object.fromEntries([...html.attributes].filter((a) => a.name !== 'data-deft-browser-features').map((a) => [a.name, a.value])),
      bodyClass: document.body.className,
    };
  });
}

// ---- Part B: the mounted harness from the committed test, with the same stand-in ------------------------------------
const MARK = '[stub: formatting fails here]';
const STUBS = {
  'remark-gfm': `export default function remarkGfmStandIn() {
  return (_tree, file) => { if (String(file.value).includes(${JSON.stringify(MARK)})) throw new Error('stand-in formatting failure'); };
}`,
  './native-reference-chip': "import { createElement } from 'react'; export function NativeReferenceChip({ id }) { return createElement('span', null, 'ref ' + id); }",
};
const FIRST = 'Morning all. **Ovens are on at 5:00** and the first bake is sourdough.';
const MIDDLE = `**Delivery notes** for <b>Friday</b> ${MARK}\n  - van at 6\n  - shop at 8`;
const EDITED = '**Delivery notes** for Friday:\n\n- van at 6\n- shop at 8';
const LAST = 'Bread is **ready** at 6';

async function harnessBundle() {
  const component = path.join(web, 'src/components/native-mention-markdown.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeMentionMarkdown } from ${JSON.stringify(component)};
const row = (id, name, content) => createElement('article', { id, className: 'px-4 py-2' },
  createElement('div', { className: 'text-sm font-semibold' }, name),
  createElement('div', { className: 'message-content' }, createElement(NativeMentionMarkdown, { chat: true, content })));
function Messages() {
  const [middle, setMiddle] = useState(${JSON.stringify(MIDDLE)});
  window.setMiddle = setMiddle;
  return createElement('main', { style: { maxWidth: 760, margin: '0 auto', paddingTop: 24 } },
    row('first', 'Nisha Rao', ${JSON.stringify(FIRST)}),
    row('middle', 'Tomas Berg', middle),
    row('last', 'Priya Shah', ${JSON.stringify(LAST)}));
}
createRoot(document.getElementById('root')).render(createElement(Messages));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'markdown-stubs',
      setup(b) {
        b.onResolve({ filter: /^(remark-gfm|\.\/native-reference-chip)$/ }, (args) => ({ path: args.path, namespace: 'markdown-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'markdown-stub' }, (args) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

async function partB(handle, look, script) {
  const { page } = handle;
  const attrs = Object.entries(look?.htmlAttrs ?? {}).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');
  const body = `<!doctype html><html${attrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style>${(look?.css ?? '').replace(/<\/style/gi, '<\\/style')}</style></head><body class="${look?.bodyClass ?? ''}"><div id="root"></div></body></html>`;
  await page.route('**/*', (route) => (new URL(route.request().url()).pathname === '/messages'
    ? route.fulfill({ contentType: 'text/html', body })
    : route.abort()));
  const styled = Boolean(look?.css);
  await check('harness', 'The real NativeMentionMarkdown, with a stand-in that makes the middle message fail', handle, async () => {
    await page.goto('http://127.0.0.1/messages');
    await page.addScriptTag({ content: script });
    await page.locator('#last strong').waitFor();
    return styled ? 'styled with the app\'s own CSS from Part A' : 'Part A gave no CSS; the page is unstyled';
  });
  await check('fallback', 'The middle message shows as plain text, exactly as written', handle, async () => {
    const plain = page.locator('#middle [data-message-format="plain"]');
    await plain.waitFor();
    assert.equal(await plain.evaluate((el) => el.textContent), MIDDLE);
    assert.equal(await page.locator('#middle b, #middle strong, #middle li').count(), 0, 'nothing in it is read as HTML or formatting');
    const classes = (await plain.getAttribute('class')).split(/\s+/);
    assert.ok(classes.includes('whitespace-pre-wrap') && classes.includes('break-words'), classes.join(' '));
    if (styled) assert.equal(await plain.evaluate((el) => getComputedStyle(el).whiteSpace), 'pre-wrap');
  });
  await check('fallback', 'The messages above and below keep their formatting', handle, async () => {
    assert.equal(await page.locator('#first strong').innerText(), 'Ovens are on at 5:00');
    assert.equal(await page.locator('#last strong').innerText(), 'ready');
    assert.equal(await page.locator('[data-message-format="plain"]').count(), 1);
    await shot(handle, `${handle.name}-plain-between-formatted`);
  });
  await check('fallback', 'Nothing escapes to the page', handle, async () => {
    assert.deepEqual(pageErrors.filter((e) => e.context === handle.name), []);
  });
  await check('edit', 'The middle message is edited and formats again', handle, async () => {
    await page.evaluate((text) => window.setMiddle(text), EDITED);
    await page.locator('#middle strong').waitFor();
    assert.equal(await page.locator('#middle strong').innerText(), 'Delivery notes');
    assert.equal(await page.locator('#middle li').count(), 2);
    assert.equal(await page.locator('[data-message-format="plain"]').count(), 0);
    assert.equal(await page.locator('#first strong').innerText(), 'Ovens are on at 5:00');
    assert.equal(await page.locator('#last strong').innerText(), 'ready');
    await shot(handle, `${handle.name}-edited-formats-again`);
  });
}

// ---- Run ----------------------------------------------------------------------------------------------------------
const looks = {};
try {
  for (const [name, phone, theme] of [['laptop-light', false, 'light'], ['phone-dark', true, 'dark']]) {
    const handle = await openContext(`a-${name}`, { phone, theme });
    try { looks[name] = await partA(handle).catch(() => null); } finally { await closeContext(handle); }
  }
  part = 'B';
  const script = await harnessBundle();
  for (const [name, phone, theme] of [['laptop-light', false, 'light'], ['phone-dark', true, 'dark']]) {
    const handle = await openContext(`b-${name}`, { phone, theme });
    try { await partB(handle, looks[name], script); } finally { await closeContext(handle); }
  }
  part = 'A';
  const partAErrors = pageErrors.filter((e) => e.part === 'A');
  checks.push({ id: checks.length + 1, part: 'A', area: 'page', title: 'No uncaught page errors or 5xx answers in Part A', status: partAErrors.length ? 'fail' : 'pass', screenshots: [], ...(partAErrors.length ? { error: JSON.stringify(partAErrors).slice(0, 1500) } : {}) });
} finally {
  await writeSummary();
  await browser.close().catch(() => {});
}
const failed = checks.filter((c) => c.status === 'fail');
console.log(`${checks.length - failed.length} of ${checks.length} checks passed.`);
if (failed.length || checks.length === 0) process.exit(1);
