// Browser evidence for PR #815: an approved agent knowledge page change only
// updates or links pages the requester may see. Runs the same journey at
// 1280×800 (light) and 390×844 (dark), each against its own fresh copy of a
// made-up workspace, "Cedar Press".
//
// Journey, per viewport:
//   1. Sam Rivera (member) opens Inbox → Needs you: four pending wiki_write cards.
//   2. Sam approves A, B, C, D in the browser. A (a company page plus a link to
//      a company page) is applied. B (Nora's personal page), C (a page of a
//      private channel Sam is not in) and D (a company page plus a link to that
//      channel page) are refused with the same "not found" answer a missing
//      page gets, and stay on screen with their full reason.
//   3. Sam opens Knowledge: the two company pages are listed, the personal and
//      channel pages are not; House Style Guide is at v2, shows the new text and
//      links only Autumn Print Schedule.
//   4. Nora Patel signs in on the same page: her personal page and the channel
//      page are unchanged at v1 with no links.
// Every claim is also checked against the running API and written to
// summary.json. Exits 1 when any check fails.
//
// Inputs: DEFT_WIKI_VISIBILITY_EVIDENCE_FIXTURE (written by
// apps/api/test/fixtures/seed-agent-wiki-write-visibility-evidence.ts) and
// DEFT_WIKI_VISIBILITY_EVIDENCE_DIR (defaults to
// $RUNNER_TEMP/agent-wiki-write-visibility-evidence).
import { readFile, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_WIKI_VISIBILITY_EVIDENCE_FIXTURE;
const output = process.env.DEFT_WIKI_VISIBILITY_EVIDENCE_DIR
  ?? (process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, 'agent-wiki-write-visibility-evidence') : undefined);
if (!fixturePath || !output) throw new Error('DEFT_WIKI_VISIBILITY_EVIDENCE_FIXTURE and an evidence directory are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const webBase = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const rawVideoDir = path.join(output, 'raw-videos');
await mkdir(rawVideoDir, { recursive: true });

const STEP_HOLD_MS = 2500;
const CARD_ORDER = ['A', 'B', 'C', 'D'];
const REFUSED = ['B', 'C', 'D'];
const APPROVE_BUTTON = /Approve save/;
const NOT_FOUND_LINE = /^Wiki page ".+" not found$/;
const FAILED_HEADLINE = /^Approved, but .+ did not complete\.$/;
const SAM_UPDATED_PHRASE = 'footnote guidelines for autumn titles';

const JOURNEYS = [
  {
    key: 'desktop-1280-light',
    label: 'Laptop 1280 × 800, light',
    copy: 'desktop',
    viewport: { width: 1280, height: 800 },
    theme: 'light',
    mobile: false,
  },
  {
    key: 'mobile-390-dark',
    label: 'Phone 390 × 844, dark',
    copy: 'mobile',
    viewport: { width: 390, height: 844 },
    theme: 'dark',
    mobile: true,
  },
];
const SHOTS = [
  '01-inbox-pending',
  '02-inbox-after-approvals',
  '03-knowledge-sam-style-guide',
  '04-knowledge-nora-personal',
  '05-knowledge-nora-channel',
];

const allChecks = [];
const viewports = {};

function run(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function makeCheck(journeyKey, list) {
  return (name, ok, detail) => {
    const entry = { viewport: journeyKey, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) };
    list.push(entry);
    allChecks.push(entry);
    console.log(`${ok ? 'PASS' : 'FAIL'} [${journeyKey}] ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  };
}

// ── Video ────────────────────────────────────────────────────────────────────

function probeVideo(file) {
  const format = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', file]);
  const seconds = Number.parseFloat((format.stdout ?? '').trim());
  const frames = run('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames,width,height,codec_name', '-of', 'json', file]);
  let stream = {};
  try { stream = JSON.parse(frames.stdout ?? '{}').streams?.[0] ?? {}; } catch { /* reported below */ }
  return {
    seconds: Number.isFinite(seconds) ? Number(seconds.toFixed(2)) : null,
    frames: Number.parseInt(stream.nb_read_frames ?? '0', 10) || 0,
    width: stream.width ?? null,
    height: stream.height ?? null,
    codec: stream.codec_name ?? null,
  };
}

async function finishVideo(journey, rawPath, check, record) {
  const finalName = `${journey.key}.mp4`;
  const finalPath = path.join(output, journey.key, finalName);
  const encode = run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', rawPath,
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-movflags', '+faststart', '-an', finalPath]);
  check(`${finalName} was converted from the recording with ffmpeg`, encode.status === 0,
    encode.status === 0 ? undefined : (encode.stderr ?? '').slice(-800));
  if (encode.status !== 0) return;
  const bytes = (await stat(finalPath)).size;
  const probe = probeVideo(finalPath);
  check(`${finalName} has a duration above 0 seconds (ffprobe)`, (probe.seconds ?? 0) > 0, `${probe.seconds ?? 'unknown'} s`);
  check(`${finalName} has video frames (ffprobe)`, probe.frames > 0, `${probe.frames} frames`);
  record.video = { file: `${journey.key}/${finalName}`, bytes, ...probe };
}

// ── Page helpers ─────────────────────────────────────────────────────────────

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

async function hold(page, caption, ms = STEP_HOLD_MS) {
  if (caption) await setCaption(page, caption);
  await page.waitForTimeout(ms);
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

/**
 * The app scrolls inside its own panels, so a plain full-page screenshot stops
 * at the viewport. Grow the viewport height (width unchanged, so the layout is
 * the same) until no panel scrolls, take the full-page screenshot, restore.
 */
async function fullShot(page, journey, name, record) {
  const file = path.join(output, journey.key, `${name}.png`);
  await setCaptionHidden(page, true);
  await scrollAllToTop(page);
  let height = journey.viewport.height;
  for (let pass = 0; pass < 3; pass += 1) {
    const overflow = await page.evaluate(() => {
      let extra = 0;
      for (const element of document.querySelectorAll('*')) {
        const style = getComputedStyle(element);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && element.scrollHeight > element.clientHeight + 1) {
          extra = Math.max(extra, element.scrollHeight - element.clientHeight);
        }
      }
      return extra;
    });
    if (overflow <= 0) break;
    height = Math.min(height + overflow + 24, 6000);
    await page.setViewportSize({ width: journey.viewport.width, height });
    await page.waitForTimeout(400);
  }
  await page.screenshot({ path: file, fullPage: true });
  if (height !== journey.viewport.height) {
    await page.setViewportSize(journey.viewport);
    await page.waitForTimeout(300);
  }
  await setCaptionHidden(page, false);
  record.screenshots.push(`${journey.key}/${name}.png`);
}

async function signIn(page, person, password, caption) {
  await page.goto(webBase + '/login', { waitUntil: 'domcontentloaded' });
  // The server-rendered form is visible before React attaches its submit handler.
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await setCaption(page, caption);
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in for ${person.name} returned ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'), { timeout: 60_000 });
}

/** Signs out in place, keeping the same page (and so one continuous recording). */
async function signOut(page, context) {
  await page.evaluate(() => {
    const theme = localStorage.getItem('deft-theme');
    localStorage.clear();
    sessionStorage.clear();
    if (theme) localStorage.setItem('deft-theme', theme);
  });
  await context.clearCookies();
}

async function authHeaders(page) {
  const token = await page.evaluate(() => localStorage.getItem('deft-access-token'));
  if (!token) throw new Error('No access token after sign-in');
  return { Authorization: `Bearer ${token}` };
}

async function apiGet(page, pathName) {
  const response = await page.request.get(apiBase + pathName, { headers: await authHeaders(page) });
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  return { status: response.status(), body };
}

async function openKnowledge(page) {
  await page.goto(webBase + '/knowledge', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /House Style Guide/ }).first().waitFor({ timeout: 90_000 });
  await page.waitForTimeout(500);
}

async function openPageFromList(page, title, slug) {
  const detail = page.waitForResponse((r) => r.request().method() === 'GET'
    && new URL(r.url()).pathname === `/api/wiki/${slug}`, { timeout: 60_000 });
  await page.getByRole('button', { name: new RegExp(title) }).first().click();
  const response = await detail;
  await page.getByRole('heading', { level: 1, name: title, exact: true }).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  return response.status();
}

/** Text, visibility and clipping of an element, as the reader sees it. */
function renderedText(locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const text = (element.textContent ?? '').trim();
    return {
      text,
      visible: style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0 && box.width > 0 && box.height > 0,
      clipped: element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1,
      ellipsis: text.endsWith('...') || text.endsWith('…'),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  });
}

// ── Journey ──────────────────────────────────────────────────────────────────

async function runJourney(browser, journey) {
  const key = journey.key;
  const copy = fixture.copies[journey.copy];
  const { sam, nora } = copy.people;
  const actions = copy.actions;
  const checks = [];
  const check = makeCheck(key, checks);
  const record = {
    label: journey.label,
    viewport: journey.viewport,
    theme: journey.theme,
    workspace: `${copy.orgName} (${copy.orgSlug}, made-up)`,
    checks,
    approvals: {},
    api: {},
    pageErrors: [],
    server5xxResponses: [],
    screenshots: [],
    video: null,
  };
  viewports[key] = record;
  await mkdir(path.join(output, key), { recursive: true });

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
  const page = await context.newPage();
  page.on('pageerror', (error) => record.pageErrors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 500) {
      record.server5xxResponses.push(`${response.status()} ${response.request().method()} ${response.url().split('?')[0]}`);
    }
  });

  try {
    // ── 1. Sam's Inbox: four pending cards ────────────────────────────────────
    await signIn(page, sam, fixture.password, `${journey.label} · Signing in to Cedar Press as Sam Rivera (member)`);
    await page.goto(webBase + '/inbox', { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { level: 1, name: 'Inbox', exact: true }).first().waitFor({ timeout: 90_000 });
    for (const card of CARD_ORDER) {
      await page.locator(`#approval-${actions[card].id}`).waitFor({ state: 'visible', timeout: 90_000 });
    }
    const htmlClasses = await page.evaluate(() => document.documentElement.className);
    check(`Page renders in the ${journey.theme} theme`, htmlClasses.split(/\s+/).includes(journey.theme), htmlClasses);
    const needsYouTab = page.getByRole('tab', { name: /Needs you/ }).first();
    check('Inbox opens on the Needs you tab', (await needsYouTab.getAttribute('aria-selected')) === 'true');

    const pending = await apiGet(page, '/api/attention?lane=needs_you&state=open');
    const pendingApprovals = (pending.body?.items ?? []).filter((item) => item.approval).map((item) => item.approval);
    record.api.pendingBefore = pendingApprovals.map((approval) => ({ id: approval.id, action: approval.action, slug: approval.params?.slug ?? null }));
    for (const card of CARD_ORDER) {
      const approval = pendingApprovals.find((entry) => entry.id === actions[card].id);
      check(`API: Card ${card} is a pending wiki_write approval in Sam's Needs you list`,
        pending.status === 200 && approval?.action === 'wiki_write' && approval?.approval_status === 'pending'
          && approval?.params?.slug === actions[card].slug && approval?.viewer_can_approve !== false,
        { status: pending.status, action: approval?.action ?? null, slug: approval?.params?.slug ?? null });
      const button = page.locator(`#approval-${actions[card].id}`).getByRole('button', { name: APPROVE_BUTTON });
      check(`UI: Card ${card} (${actions[card].slug}) shows an Approve save button`, (await button.count()) === 1 && await button.isVisible());
    }
    await hold(page, 'Step 1 · Inbox → Needs you: four knowledge page changes wait for Sam’s approval');
    await fullShot(page, journey, SHOTS[0], record);

    // ── 2. Approve A, B, C, D in order ────────────────────────────────────────
    let refusedSoFar = 0;
    for (const card of CARD_ORDER) {
      const action = actions[card];
      const cardBox = page.locator(`#approval-${action.id}`);
      await cardBox.scrollIntoViewIfNeeded();
      await hold(page, `Step 2 · Approving ${action.label}`, 1800);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST'
          && new URL(r.url()).pathname === `/api/agent/actions/${action.id}/approve`, { timeout: 90_000 }),
        cardBox.getByRole('button', { name: APPROVE_BUTTON }).click(),
      ]);
      const status = response.status();
      let body = null;
      try { body = await response.json(); } catch { /* reported below */ }
      record.approvals[card] = { slug: action.slug, related_slugs: action.related_slugs, httpStatus: status, body };
      // The settled card leaves the pending list once the Inbox refreshes.
      await cardBox.waitFor({ state: 'detached', timeout: 60_000 });
      check(`Card ${card} left the pending list after approval`, (await cardBox.count()) === 0);

      if (card === 'A') {
        check('Card A approval succeeded (HTTP 200, page updated)',
          status === 200 && body?.success === true && body?.result?.action === 'updated' && body?.result?.slug === 'style-guide',
          { status, body });
        await hold(page, 'Card A applied: House Style Guide updated and linked to Autumn Print Schedule');
        continue;
      }

      refusedSoFar += 1;
      check(`Card ${card} approval answered the neutral "not found" refusal`,
        status === 200 && body?.status === 'failed' && body?.error === action.expected,
        { status, body, expected: action.expected });
      const reasons = page.locator('p').filter({ hasText: NOT_FOUND_LINE });
      await page.waitForFunction(({ count, source }) => {
        const pattern = new RegExp(source);
        return [...document.querySelectorAll('p')].filter((p) => pattern.test((p.textContent ?? '').trim())).length === count;
      }, { count: refusedSoFar, source: NOT_FOUND_LINE.source }, { timeout: 30_000 });
      const shown = await renderedText(reasons.nth(refusedSoFar - 1));
      check(`Card ${card} stays on screen with its full reason: ${action.expected}`,
        shown.text === action.expected && shown.visible && !shown.clipped && !shown.ellipsis, shown);
      await hold(page, `Card ${card} refused: ${action.expected}`);
    }

    // All three refusals at once, in the order they were approved.
    const reasons = page.locator('p').filter({ hasText: NOT_FOUND_LINE });
    const finalReasons = [];
    for (let index = 0; index < await reasons.count(); index += 1) finalReasons.push(await renderedText(reasons.nth(index)));
    const expectedReasons = REFUSED.map((card) => actions[card].expected);
    check('Cards B, C and D stay on /inbox with their full "not found" reasons, in order',
      finalReasons.length === 3
        && finalReasons.every((shown, index) => shown.text === expectedReasons[index] && shown.visible && !shown.clipped && !shown.ellipsis),
      { expected: expectedReasons, shown: finalReasons });
    const headlines = await page.getByText(FAILED_HEADLINE).count();
    check('Three "Approved, but … did not complete." refusal cards are shown', headlines === 3, headlines);
    const pendingAfter = await apiGet(page, '/api/attention?lane=needs_you&state=open');
    const stillOpen = (pendingAfter.body?.items ?? []).filter((item) => item.approval
      && CARD_ORDER.some((card) => actions[card].id === item.approval.id)).map((item) => item.approval.id);
    record.api.pendingAfter = stillOpen;
    check('API: none of the four approvals is still waiting in Needs you', pendingAfter.status === 200 && stillOpen.length === 0,
      { status: pendingAfter.status, stillOpen });
    await hold(page, 'Step 2 · Card A applied; B, C and D refused with “not found” and kept on screen');
    await fullShot(page, journey, SHOTS[1], record);

    // ── 3. Sam's Knowledge ────────────────────────────────────────────────────
    await setCaption(page, 'Step 3 · Sam opens Knowledge');
    await openKnowledge(page);
    const samList = await apiGet(page, '/api/wiki?page=1&limit=100');
    const samSlugs = (samList.body?.pages ?? []).map((entry) => entry.slug).sort();
    record.api.samKnowledgeList = samSlugs;
    check('API: Sam’s knowledge list includes style-guide and print-schedule',
      samList.status === 200 && copy.expected.samListIncludes.every((slug) => samSlugs.includes(slug)), samSlugs);
    check('API: Sam’s knowledge list excludes nora-reading-notes and editorial-calendar',
      samList.status === 200 && copy.expected.samListExcludes.every((slug) => !samSlugs.includes(slug)), samSlugs);
    for (const slug of copy.expected.samListExcludes) {
      const hidden = await apiGet(page, `/api/wiki/${slug}`);
      record.api[`samRead:${slug}`] = { status: hidden.status, body: hidden.body };
      check(`API: Sam reading ${slug} answers 404 not found`, hidden.status === 404, { status: hidden.status, body: hidden.body });
    }
    const listButtons = async (title) => page.getByRole('button', { name: new RegExp(title) }).count();
    check('UI: Sam’s Knowledge list shows House Style Guide and Autumn Print Schedule',
      (await listButtons('House Style Guide')) >= 1 && (await listButtons('Autumn Print Schedule')) >= 1);
    check('UI: Sam’s Knowledge list does not show Nora Reading Notes or Editorial Board Calendar',
      (await page.getByText('Nora Reading Notes').count()) === 0 && (await page.getByText('Editorial Board Calendar').count()) === 0);
    await hold(page, 'Step 3 · Sam sees the two company pages only');

    const styleStatus = await openPageFromList(page, 'House Style Guide', 'style-guide');
    const style = await apiGet(page, '/api/wiki/style-guide');
    const styleLinks = (style.body?.linked_pages ?? []).map((entry) => entry.slug);
    record.api.styleGuide = { status: style.status, version: style.body?.version, content: style.body?.content, linked_pages: styleLinks };
    check('API: style-guide is at version 2', style.status === 200 && style.body?.version === copy.expected.styleGuide.version, style.body?.version);
    check('API: style-guide holds Card A’s text', style.body?.content === copy.expected.styleGuide.content, style.body?.content);
    check('API: style-guide does not hold Card D’s text',
      typeof style.body?.content === 'string' && !style.body.content.includes(actions.D.params.content), style.body?.content);
    check('API: style-guide has exactly 1 link, to print-schedule, and none to editorial-calendar',
      styleLinks.length === 1 && styleLinks[0] === 'print-schedule' && !styleLinks.includes('editorial-calendar'), styleLinks);
    check('UI: style-guide detail loaded', styleStatus === 200, styleStatus);
    check('UI: style-guide shows v2', await page.getByText('v2', { exact: true }).first().isVisible());
    check('UI: style-guide shows the updated text', await page.getByText(SAM_UPDATED_PHRASE).first().isVisible());
    check('UI: style-guide shows Company memory', await page.getByText('Company memory', { exact: true }).first().isVisible());
    const linkedHeading = page.getByRole('heading', { name: /Linked Pages \(1\)/ }).first();
    check('UI: style-guide shows Linked Pages (1) with Autumn Print Schedule',
      await linkedHeading.isVisible() && await page.getByRole('button', { name: /Autumn Print Schedule/ }).first().isVisible());
    check('UI: style-guide does not show Editorial Board Calendar', (await page.getByText('Editorial Board Calendar').count()) === 0);
    await hold(page, 'Step 3 · House Style Guide: v2, new text, linked only to Autumn Print Schedule');
    await fullShot(page, journey, SHOTS[2], record);

    // ── 4. Nora's pages are unchanged ─────────────────────────────────────────
    await setCaption(page, 'Step 4 · Signing out Sam; signing in as Nora Patel (owner)');
    await page.waitForTimeout(1200);
    await signOut(page, context);
    await signIn(page, nora, fixture.password, `${journey.label} · Signing in to Cedar Press as Nora Patel (owner)`);
    await setCaption(page, 'Step 4 · Nora opens Knowledge');
    await openKnowledge(page);
    const noraList = await apiGet(page, '/api/wiki?page=1&limit=100');
    record.api.noraKnowledgeList = (noraList.body?.pages ?? []).map((entry) => entry.slug).sort();
    check('API: Nora is signed in and sees all four pages',
      noraList.status === 200 && ['style-guide', 'print-schedule', 'nora-reading-notes', 'editorial-calendar']
        .every((slug) => record.api.noraKnowledgeList.includes(slug)), record.api.noraKnowledgeList);
    await hold(page, 'Step 4 · Nora sees her personal page and the #editorial-board page');

    const noraPages = [
      { key: 'noraNotes', slug: 'nora-reading-notes', title: 'Nora Reading Notes', badge: 'Personal memory', shot: SHOTS[3] },
      { key: 'editorialCalendar', slug: 'editorial-calendar', title: 'Editorial Board Calendar', badge: 'Channel memory', shot: SHOTS[4] },
    ];
    for (const target of noraPages) {
      const expected = copy.expected[target.key];
      const detailStatus = await openPageFromList(page, target.title, target.slug);
      const read = await apiGet(page, `/api/wiki/${target.slug}`);
      const links = read.body?.linked_pages ?? [];
      const backlinks = read.body?.backlinks ?? [];
      record.api[`nora:${target.slug}`] = {
        status: read.status, version: read.body?.version, content: read.body?.content,
        linked_pages: links.map((entry) => entry.slug), backlinks: backlinks.map((entry) => entry.slug),
      };
      check(`API: ${target.slug} is still at version 1`, read.status === 200 && read.body?.version === expected.version, read.body?.version);
      check(`API: ${target.slug} keeps its original text`, read.body?.content === expected.content, read.body?.content);
      check(`API: ${target.slug} has 0 links`, links.length === expected.links, links.map((entry) => entry.slug));
      check(`API: no page links to ${target.slug}`, backlinks.length === 0, backlinks.map((entry) => entry.slug));
      check(`UI: ${target.slug} detail loaded`, detailStatus === 200, detailStatus);
      check(`UI: ${target.slug} shows ${target.badge}`, await page.getByText(target.badge, { exact: true }).first().isVisible());
      check(`UI: ${target.slug} shows v1`, await page.getByText('v1', { exact: true }).first().isVisible());
      check(`UI: ${target.slug} shows its original text`, await page.getByText(expected.content).first().isVisible());
      check(`UI: ${target.slug} shows no Linked Pages`, (await page.getByRole('heading', { name: /Linked Pages/ }).count()) === 0);
      await hold(page, `Step 4 · ${target.title} (${target.badge}): unchanged, v1, no links`);
      await fullShot(page, journey, target.shot, record);
      if (target.key === 'noraNotes') {
        await page.getByRole('button', { name: /Back to Knowledge/ }).click();
        await page.getByRole('button', { name: /Editorial Board Calendar/ }).first().waitFor({ timeout: 30_000 });
      }
    }
    await hold(page, `${journey.label} · Journey complete`, 2000);
    check('Journey completed', true);
  } catch (error) {
    check('Journey completed', false, error instanceof Error ? error.message : String(error));
    await setCaptionHidden(page, true);
    await page.screenshot({ path: path.join(output, key, 'failure.png'), fullPage: false }).catch(() => {});
    console.log((await page.locator('body').innerText().catch(() => '')).slice(-3000));
  } finally {
    check('Zero page errors', record.pageErrors.length === 0, record.pageErrors);
    check('Zero 5xx responses', record.server5xxResponses.length === 0, record.server5xxResponses);
    const expectedShots = SHOTS.map((name) => `${key}/${name}.png`);
    check('All 5 screenshots were taken', expectedShots.every((name) => record.screenshots.includes(name)),
      expectedShots.filter((name) => !record.screenshots.includes(name)));
    const video = page.video();
    await context.close();
    if (video) {
      const rawPath = path.join(rawVideoDir, `${key}-raw.webm`);
      await video.saveAs(rawPath);
      await finishVideo(journey, rawPath, check, record);
    } else {
      check(`${key}.mp4 was recorded`, false);
    }
  }
}

const browser = await chromium.launch({ headless: true, slowMo: 200 });
try {
  for (const journey of JOURNEYS) await runJourney(browser, journey);
} finally {
  await browser.close();
  await rm(rawVideoDir, { recursive: true, force: true });
}

const failed = allChecks.filter((entry) => !entry.ok);
await writeFile(path.join(output, 'summary.json'), JSON.stringify({
  title: 'Approved agent knowledge page changes respect page visibility',
  pullRequest: 815,
  workspace: 'Cedar Press (made-up; one fresh copy per viewport)',
  passed: failed.length === 0,
  failedChecks: failed.length,
  totalChecks: allChecks.length,
  viewports,
}, null, 2));
console.log(`${allChecks.length - failed.length}/${allChecks.length} checks passed`);
if (failed.length > 0) process.exitCode = 1;
