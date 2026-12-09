// Evidence for posting alerts into a channel from a script, run on GitHub
// Actions only (.github/workflows/script-channel-alert-evidence.yml). Made-up
// people (apps/api/test/fixtures/seed-script-channel-alert-evidence.ts).
//
// Nadia Brook, owner of Larkspur Freight, makes an AI employee "Build Bot"
// over the API the create screen uses: the most cautious trust level, a low
// daily action cap, every tool but send_message switched off. A small shell
// script (curl + jq, saved in the artifact as post-alert.sh) then posts with
// its key. The key lives only in this process: it is never printed, never
// shown on screen and never written to a file, and the run checks that no
// saved file contains it.
//
// One video, one continuous take, each step named in a caption bar. The
// process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const fixturePath = process.env.DEFT_ALERT_EVIDENCE_FIXTURE;
const output = process.env.DEFT_ALERT_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('DEFT_ALERT_EVIDENCE_FIXTURE and DEFT_ALERT_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owner, deploysId, privateId } = fixture;
const web = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
const rawVideoDir = path.join(os.tmpdir(), 'alert-evidence-raw-video');
const scriptDir = await (async () => { const dir = path.join(os.tmpdir(), 'alert-evidence-scripts'); await mkdir(dir, { recursive: true }); return dir; })();
await mkdir(videoDir, { recursive: true });
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const MAX_VIDEO_SECONDS = 60;
const CAPTION_LEAD_MS = 2000;
const HOLD_MS = 2500;
const DAILY_CAP = 4;
const ALERT = 'Deploy 412 finished';

const summary = {
  lane: 'SECFIX (script channel alerts demo)',
  evidence_commit: process.env.EVIDENCE_HEAD_SHA || null,
  base: process.env.EVIDENCE_PARENT_SHA || null,
  run_url: process.env.EVIDENCE_RUN_URL || null,
  people: 'made up (apps/api/test/fixtures/seed-script-channel-alert-evidence.ts)',
  key_handling: 'the employee key stays in the journey process; it is never printed, shown or saved',
  employee: {},
  script_runs: [],
  inbox: {},
  video_standard: {
    slow_mo_ms: 250, caption_lead_ms: CAPTION_LEAD_MS, step_hold_ms: HOLD_MS,
    caption_bar: 'names each step; left out of the screenshots',
    length_seconds: [MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS], max_megabytes: 10,
  },
  checks: [],
  screenshots: [],
  videos: [],
  console_errors: [],
};

let failed = 0;
const note = (name, pass, detail) => {
  summary.checks.push({ name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
let employeeKey = '';
// Anything that leaves this process goes through hide() first.
const hide = (value) => (employeeKey ? String(value ?? '').split(employeeKey).join('[key hidden]') : String(value ?? ''));
async function check(page, name, fn) {
  try {
    const detail = await fn();
    note(name, true, typeof detail === 'string' ? hide(detail) : undefined);
  } catch (error) {
    note(name, false, hide(clean(error?.message ?? error)).slice(0, 400));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 70)}.png`), fullPage: true }).catch(() => {});
  }
}

// ── The customer's script ──────────────────────────────────────────────────
// check_reply is the part every script shares: only a reply that names the
// posted message counts as success; a reply held for approval, an error or a
// refusal is a failure.
const CHECK_REPLY = String.raw`check_reply() {
  local status="$1" reply="$2"
  if [ "$status" = "200" ] && jq -e '.isError != true and ((.content[0].text | fromjson? | .message_id) | type == "string")' "$reply" >/dev/null 2>&1; then
    echo "Posted: message $(jq -r '.content[0].text | fromjson | .message_id' "$reply")"
    return 0
  fi
  echo "Not posted (HTTP $status): $(jq -r '((.content[0].text // "") | fromjson? | .status) // .content[0].text // .error.message // .error // "no reply"' "$reply" 2>/dev/null | head -c 300)"
  return 1
}`;
const scriptFor = (bodyJq, header) => String.raw`#!/usr/bin/env bash
${header}
set -uo pipefail
${CHECK_REPLY}
body=$(jq -n --arg channel "$DEFT_CHANNEL_ID" --arg text "$1" \
  '${bodyJq}')
reply=$(mktemp)
trap 'rm -f "$reply"' EXIT
status=$(curl -sS -o "$reply" -w '%{http_code}' -X POST "$DEFT_URL/api/mcp/v1/tools/call" \
  -H "Authorization: Bearer $DEFT_KEY" -H "Content-Type: application/json" --data "$body")
check_reply "$status" "$reply"
`;
const SCRIPTS = {
  'post-alert.sh': scriptFor(
    '{name: "send_message", arguments: {target: {space_id: $channel}, content: $text}}',
    [
      '# Post a message into a Deft channel as your AI employee.',
      '# Usage: ./post-alert.sh "Deploy 412 finished"',
      '# Needs DEFT_URL (your Deft address), DEFT_KEY (the employee key, kept in',
      '# your CI secrets) and DEFT_CHANNEL_ID (the channel id).',
    ].join('\n'),
  ),
  // Demo only: the same call with one extra argument, which a cautious
  // employee's message may not carry without approval.
  'post-alert-extra-argument.sh': scriptFor(
    '{name: "send_message", arguments: {target: {space_id: $channel}, content: $text, note: "from the deploy job"}}',
    '# Demo only: post-alert.sh with one extra argument (note).',
  ),
  // Demo only: a tool that is switched off for the employee.
  'create-task.sh': scriptFor(
    '{name: "__BLOCKED_TOOL__", arguments: {title: $text}}',
    '# Demo only: calls a tool that is switched off for the employee.',
  ),
};

async function runScript(file, args, channelId) {
  const target = path.join(scriptDir, file);
  const started = Date.now();
  try {
    const { stdout, stderr } = await run('bash', [target, ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DEFT_URL: apiBase, DEFT_KEY: employeeKey, DEFT_CHANNEL_ID: channelId },
      timeout: 60_000,
    });
    return { exit: 0, out: hide(clean(`${stdout} ${stderr}`)), ms: Date.now() - started };
  } catch (error) {
    return { exit: error.code ?? 1, out: hide(clean(`${error.stdout ?? ''} ${error.stderr ?? ''}`)), ms: Date.now() - started };
  }
}

async function api(method, route, { token, body } = {}) {
  const response = await fetch(`${apiBase}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

// Rows that would make an Inbox item or a phone alert for Nadia, and Build
// Bot's daily action count, read straight from the run's database.
const { Client } = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const database = new Client({ connectionString: process.env.DATABASE_URL });
await database.connect();
async function probe(employeeId) {
  const one = async (text, values) => Number((await database.query(text, values)).rows[0]?.n ?? 0);
  return {
    notifications: await one('SELECT count(*) AS n FROM notifications WHERE user_id = $1', [owner.id]),
    attention_items: await one('SELECT count(*) AS n FROM attention_items WHERE user_id = $1', [owner.id]),
    attention_deliveries: await one('SELECT count(*) AS n FROM attention_deliveries WHERE user_id = $1', [owner.id]),
    delivery_jobs: await one("SELECT count(*) AS n FROM job_queue WHERE name IN ('attention-delivery', 'notification-attention-sync') AND data::text LIKE $1", [`%${owner.id}%`]),
    daily_action_count: employeeId ? await one('SELECT daily_action_count AS n FROM agent_employees WHERE id = $1', [employeeId]) : null,
  };
}

// ── Captions, shots and the video ──────────────────────────────────────────
const showCaption = (text) => {
  if (window.top !== window) return;
  window.__evidenceCaption = text;
  const paint = () => {
    if (!document.body) return;
    let bar = document.getElementById('evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'evidence-caption';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
        + 'background:rgba(17,24,39,0.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;text-align:center;pointer-events:none';
      document.body.appendChild(bar);
    }
    bar.textContent = window.__evidenceCaption;
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paint, { once: true });
  else paint();
};
let stepNumber = 0;
let currentCaption = '';
async function paintCaption(page) {
  if (currentCaption) await page.evaluate(showCaption, currentCaption).catch(() => {});
}
async function say(page, text) {
  stepNumber += 1;
  currentCaption = `${stepNumber}. ${text}`;
  await page.addInitScript(showCaption, currentCaption);
  await paintCaption(page);
  await page.waitForTimeout(CAPTION_LEAD_MS);
}
let shots = 0;
async function shot(page, label) {
  shots += 1;
  const name = `${String(shots).padStart(2, '0')}-${label}.png`;
  await page.screenshot({ path: path.join(output, name), fullPage: true, style: '#evidence-caption { display: none !important; }' });
  summary.screenshots.push(name);
}
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
// A terminal-style page showing the script runs. The key is never on it: the
// command line shows the variable name, and every output line went through hide().
async function terminal(page, title, runs) {
  const lines = runs.map((r) => `<div class="cmd">$ DEFT_KEY=&lt;from CI secrets&gt; DEFT_CHANNEL_ID=${escapeHtml(r.channelLabel)} ./${escapeHtml(r.file)} "${escapeHtml(r.message)}"</div>`
    + `<div class="${r.exit === 0 ? 'ok' : 'bad'}">${escapeHtml(r.out)}</div><div class="exit">exit ${r.exit}</div>`).join('');
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#0b1020;color:#e5e7eb;font:15px/1.55 ui-monospace,Menlo,Consolas,monospace}
    .wrap{padding:36px 44px} h1{font:600 18px system-ui,sans-serif;color:#cbd5e1;margin:0 0 22px}
    .cmd{color:#93c5fd;margin-top:18px;white-space:pre-wrap;word-break:break-all} .ok{color:#86efac;white-space:pre-wrap}
    .bad{color:#fca5a5;white-space:pre-wrap;word-break:break-word} .exit{color:#94a3b8}
  </style></head><body><div class="wrap"><h1>${escapeHtml(title)}</h1>${lines}</div></body></html>`);
  await paintCaption(page);
}
async function webmSeconds(file) {
  const data = await readFile(file);
  const head = data.subarray(0, Math.min(data.length, 65536));
  let scale = 1_000_000;
  const scaleAt = head.indexOf(Buffer.from([0x2a, 0xd7, 0xb1]));
  if (scaleAt >= 0) {
    const size = head[scaleAt + 3] & 0x7f;
    if (size >= 1 && size <= 6 && scaleAt + 4 + size <= head.length) scale = head.readUIntBE(scaleAt + 4, size);
  }
  for (const [marker, read] of [[0x88, (at) => head.readDoubleBE(at)], [0x84, (at) => head.readFloatBE(at)]]) {
    const at = head.indexOf(Buffer.from([0x44, 0x89, marker]));
    if (at >= 0 && at + 3 + (marker & 0x7f) <= head.length) {
      const value = read(at + 3);
      if (Number.isFinite(value) && value > 0) return (value * scale) / 1e9;
    }
  }
  const last = data.lastIndexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  if (last >= 0) {
    let at = last + 4;
    let length = 1;
    while (length < 8 && !(data[at] & (0x80 >> (length - 1)))) length += 1;
    at += length;
    if (data[at] === 0xe7) {
      const size = data[at + 1] & 0x7f;
      if (size >= 1 && size <= 6 && at + 2 + size <= data.length) return (data.readUIntBE(at + 2, size) * scale) / 1e9;
    }
  }
  return null;
}

// ── Set-up over the API, before the camera starts ──────────────────────────
let ownerToken = '';
let employeeId = '';
let opsNewsId = '';
let blockedTool = '';
try {
  const login = await api('POST', '/api/auth/login', { body: { email: owner.email, password: fixture.password } });
  assert.equal(login.status, 200, `owner sign-in answered ${login.status}`);
  ownerToken = login.json.accessToken;

  const created = await api('POST', '/api/agent-employees', {
    token: ownerToken,
    body: {
      name: 'Build Bot',
      role: 'engineering_lead',
      system_prompt: 'Build Bot connects to Deft via MCP.',
      trust_level: 'conservative',
    },
  });
  await check(null, 'Nadia makes the AI employee "Build Bot" and gets its key once', async () => {
    assert.equal(created.status, 201, `create answered ${created.status}: ${clean(created.text).slice(0, 200)}`);
    employeeKey = created.json.api_key;
    employeeId = created.json.employee.id;
    assert.ok(typeof employeeKey === 'string' && employeeKey.length > 12);
    assert.equal(created.json.employee.trust_level, 'conservative');
    assert.equal(created.json.employee.max_daily_actions, 50, 'the default daily cap');
    summary.employee = { name: 'Build Bot', trust_level: created.json.employee.trust_level, default_max_daily_actions: created.json.employee.max_daily_actions };
    return 'trust level conservative (the most cautious); daily cap 50 by default';
  });

  // What the key can do before any tool is switched off (not on camera).
  const call = (name, args) => api('POST', '/api/mcp/v1/tools/call', { token: employeeKey, body: { name, arguments: args } });
  const replyText = (r) => clean(r.json?.content?.map((c) => c.text).join(' ') ?? r.json?.error?.message ?? r.text);
  const members = await call('member_list', {});
  const search = await call('messages_search', { query: 'Payroll' });
  const task = await call('task_create', { title: 'Check the release notes' });
  await check(null, 'with no tools switched off, the key reads the member list and public channel messages', async () => {
    assert.equal(members.status, 200);
    assert.notEqual(members.json?.isError, true, replyText(members).slice(0, 200));
    assert.match(replyText(members), /Nadia Brook/);
    assert.equal(search.status, 200);
    assert.notEqual(search.json?.isError, true, replyText(search).slice(0, 200));
    assert.match(replyText(search), /Payroll run moves to Friday/);
    return 'member_list names Nadia Brook; messages_search finds a #general message';
  });
  await check(null, 'with no tools switched off, task_create is held for approval at the cautious level', async () => {
    assert.equal(task.status, 200);
    assert.match(replyText(task), /queued_for_approval/);
    return 'queued_for_approval';
  });
  summary.employee.default_tool_calls = {
    member_list: members.json?.isError ? 'error' : 'answered',
    messages_search: search.json?.isError ? 'error' : 'answered',
    task_create: /queued_for_approval/.test(replyText(task)) ? 'queued_for_approval' : 'other',
  };
  // Start the demo with a clean count and a low cap.
  const reset = await api('POST', `/api/agent-employees/${employeeId}/action-budget/reset`, { token: ownerToken, body: {} });
  const capped = await api('PATCH', `/api/agent-employees/${employeeId}`, { token: ownerToken, body: { max_daily_actions: DAILY_CAP } });
  await check(null, `the daily count is reset and the cap lowered to ${DAILY_CAP} for this demo`, async () => {
    assert.equal(reset.status, 200, `reset answered ${reset.status}: ${clean(reset.text).slice(0, 200)}`);
    assert.equal(capped.status, 200, `cap change answered ${capped.status}`);
    assert.equal(capped.json?.max_daily_actions, DAILY_CAP);
    summary.employee.max_daily_actions = DAILY_CAP;
  });

  const before = await api('POST', '/api/mcp/v1/tools/list', { token: employeeKey, body: {} });
  const allTools = (before.json?.tools ?? []).map((t) => t.name);
  blockedTool = allTools.includes('task_create') ? 'task_create' : allTools.find((n) => n !== 'send_message' && /create|update|post/.test(n)) ?? '';
  const disabled = allTools.filter((n) => n !== 'send_message');
  const switched = await api('PUT', `/api/agent-employees/${employeeId}`, { token: ownerToken, body: { disabled_tools: disabled } });
  const after = await api('POST', '/api/mcp/v1/tools/list', { token: employeeKey, body: {} });
  await check(null, 'every tool but send_message is switched off, so the key lists only send_message', async () => {
    assert.equal(before.status, 200, `tools/list answered ${before.status}`);
    assert.ok(allTools.includes('send_message'), 'send_message was not offered');
    assert.equal(switched.status, 200, `switching tools off answered ${switched.status}: ${clean(switched.text).slice(0, 200)}`);
    const left = (after.json?.tools ?? []).map((t) => t.name);
    summary.employee.tools_before = allTools;
    summary.employee.tools_switched_off = disabled.length;
    summary.employee.tools_left = left;
    assert.deepEqual(left, ['send_message']);
    return `${allTools.length} tools offered, ${disabled.length} switched off, left: ${left.join(', ')}`;
  });

  const ops = await api('POST', '/api/spaces', { token: ownerToken, body: { name: 'ops-news', type: 'public' } });
  opsNewsId = ops.json?.id ?? ops.json?.space?.id ?? '';
  await check(null, 'a public channel #ops-news made after Build Bot, which Build Bot is not in', async () => {
    assert.ok([200, 201].includes(ops.status), `channel create answered ${ops.status}`);
    assert.ok(opsNewsId, 'no channel id in the reply');
  });

  for (const [file, body] of Object.entries(SCRIPTS)) {
    const text = body.replace('__BLOCKED_TOOL__', blockedTool || 'task_create');
    await writeFile(path.join(scriptDir, file), text, { mode: 0o755 });
    await writeFile(path.join(output, file), text);
  }
} catch (error) {
  note('the set-up ran to the end', false, hide(clean(error?.message ?? error)).slice(0, 400));
}

// ── The take ───────────────────────────────────────────────────────────────
const browser = await chromium.launch({ headless: true, slowMo: 250 });
const viewport = { width: 1440, height: 960 };
const context = await browser.newContext({ viewport, recordVideo: { dir: rawVideoDir, size: viewport } });
context.setDefaultTimeout(30_000);
context.setDefaultNavigationTimeout(120_000);
const page = await context.newPage();
page.on('pageerror', (error) => { const t = clean(error.message).slice(0, 300); if (!summary.console_errors.includes(t)) summary.console_errors.push(t); });
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  const text = clean(message.text()).slice(0, 300);
  if (text.startsWith('Failed to load resource')) return;
  if (!summary.console_errors.includes(text)) summary.console_errors.push(text);
});

const deploysLink = page.locator(`a[href="/chat?space=${deploysId}"]`).first();
const inboxBadge = page.locator('[title$=" unread item"], [title$=" unread items"]');
const inboxBadgeText = async () => ((await inboxBadge.count()) ? clean(await inboxBadge.first().innerText()) : '');
async function openPrivateChannel() {
  await page.goto(`${web}/chat?space=${privateId}`, { waitUntil: 'domcontentloaded' });
  await deploysLink.waitFor({ timeout: 120_000 });
  await paintCaption(page);
}
const runs = {};
async function scriptStep(key, file, message, channelId, channelLabel) {
  const result = await runScript(file, [message], channelId);
  runs[key] = { file, message, channelLabel, ...result };
  summary.script_runs.push({ step: key, file, channel: channelLabel, message, exit: result.exit, output: result.out });
  return runs[key];
}

try {
  await say(page, 'Nadia Brook, owner of Larkspur Freight, signs in');
  await page.goto(`${web}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-email').waitFor({ timeout: 120_000 });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), null, { timeout: 120_000 });
  await paintCaption(page);
  await page.locator('#login-email').fill(owner.email);
  await page.locator('#login-password').fill(fixture.password);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 120_000 });
  await openPrivateChannel();
  const inboxBefore = await api('GET', '/api/inbox?include_read=1', { token: ownerToken });
  const badgeBefore = await inboxBadgeText();
  const unreadBefore = await api('GET', '/api/spaces/unread', { token: ownerToken });
  const probeBefore = await probe(employeeId);
  summary.inbox.before_post = { items: inboxBefore.json?.items?.length ?? null, probe: probeBefore };

  await say(page, 'A deploy script posts "Deploy 412 finished" into #deploys with Build Bot\'s key');
  const posted = await scriptStep('post', 'post-alert.sh', ALERT, deploysId, '#deploys');
  const postedOps = await scriptStep('post_public_not_member', 'post-alert.sh', 'Deploy 412 finished (ops copy)', opsNewsId, '#ops-news');
  await terminal(page, 'Deploy job output', [runs.post, runs.post_public_not_member]);
  await check(page, 'the script posts into #deploys and says so', async () => {
    assert.equal(posted.exit, 0, posted.out);
    assert.match(posted.out, /^Posted: message /);
    return posted.out;
  });
  await check(page, 'the same key also posts into a public channel Build Bot is not in (#ops-news)', async () => {
    assert.equal(postedOps.exit, 0, postedOps.out);
    return postedOps.out;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'script-posts');

  await say(page, '#deploys shows an unread badge; the Inbox gets nothing new');
  await page.waitForTimeout(3000);
  await openPrivateChannel();
  await check(page, '#deploys shows an unread badge in the sidebar', async () => {
    // The badge is the small count next to the channel name.
    await page.waitForFunction((href) => [...(document.querySelector(`a[href="${href}"]`)?.querySelectorAll('div') ?? [])]
      .some((badge) => badge.textContent.trim() === '1'), `/chat?space=${deploysId}`, { timeout: 30_000 });
    return `sidebar: ${clean(await deploysLink.innerText())}`;
  });
  await check(page, 'the API counts one unread message in #deploys for Nadia', async () => {
    const unread = await api('GET', '/api/spaces/unread', { token: ownerToken });
    const count = (arr) => (Array.isArray(arr) ? arr : arr?.counts ?? []).find((r) => r.space_id === deploysId)?.unread ?? 0;
    assert.equal(count(unreadBefore.json), 0);
    assert.equal(count(unread.json), 1);
    return 'unread 0 before, 1 after';
  });
  await check(page, 'the post makes no Inbox item for Nadia (Inbox API, before and after)', async () => {
    const inboxAfter = await api('GET', '/api/inbox?include_read=1', { token: ownerToken });
    assert.equal(inboxAfter.status, 200);
    const beforeItems = inboxBefore.json?.items ?? [];
    const afterItems = inboxAfter.json?.items ?? [];
    summary.inbox.after_post = { items: afterItems.length };
    assert.equal(afterItems.length, beforeItems.length);
    const badgeAfter = await inboxBadgeText();
    assert.equal(badgeAfter, badgeBefore, `the Inbox badge went from "${badgeBefore}" to "${badgeAfter}"`);
    return `${beforeItems.length} items before, ${afterItems.length} after; Inbox badge "${badgeAfter || 'none'}" unchanged`;
  });
  await check(page, 'the post makes no notification, attention item or phone alert delivery for Nadia', async () => {
    const after = await probe(employeeId);
    summary.inbox.after_post.probe = after;
    for (const key of ['notifications', 'attention_items', 'attention_deliveries', 'delivery_jobs']) {
      assert.equal(after[key], probeBefore[key], `${key} went from ${probeBefore[key]} to ${after[key]}`);
    }
    return `notifications ${after.notifications}, attention items ${after.attention_items}, deliveries ${after.attention_deliveries}, delivery jobs ${after.delivery_jobs}: unchanged`;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'unread-badge-no-inbox');

  await say(page, 'Nadia opens #deploys: the post shows as Build Bot');
  await page.goto(`${web}/chat?space=${deploysId}`, { waitUntil: 'domcontentloaded' });
  await check(page, 'the post shows in #deploys under the name Build Bot', async () => {
    const message = page.getByText(ALERT, { exact: true }).first();
    await message.waitFor({ timeout: 120_000 });
    await paintCaption(page);
    const row = message.locator('xpath=ancestor::*[contains(normalize-space(.), "Build Bot")][1]');
    assert.ok(await row.count() > 0, 'no "Build Bot" next to the post');
    return clean(await row.first().innerText()).slice(0, 160);
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'deploys-post-as-build-bot');

  await say(page, 'A reply held for approval is reported as not posted');
  const held = await scriptStep('held', 'post-alert-extra-argument.sh', 'Deploy 413 finished', deploysId, '#deploys');
  await terminal(page, 'Deploy job output', [runs.held]);
  await check(page, 'a reply held for approval is a failure in the script (exit 1)', async () => {
    assert.equal(held.exit, 1, held.out);
    assert.match(held.out, /queued_for_approval/);
    return held.out;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'held-for-approval');

  await say(page, 'Posting into a private channel Build Bot is not in is refused');
  const privateRun = await scriptStep('private', 'post-alert.sh', 'Deploy 414 finished', privateId, '#payroll-review (private)');
  await terminal(page, 'Deploy job output', [runs.private]);
  await check(page, 'posting into the private channel is refused (exit 1)', async () => {
    assert.equal(privateRun.exit, 1, privateRun.out);
    assert.match(privateRun.out, /not accessible/);
    return privateRun.out;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'private-channel-refused');

  await say(page, 'A switched-off tool is refused');
  const blocked = await scriptStep('blocked', 'create-task.sh', 'Roll back deploy 412', deploysId, '#deploys');
  await terminal(page, `Calling ${blockedTool || 'task_create'} with the same key`, [runs.blocked]);
  await check(page, `a switched-off tool (${blockedTool || 'task_create'}) is refused with HTTP 403 (exit 1)`, async () => {
    assert.equal(blocked.exit, 1, blocked.out);
    assert.match(blocked.out, /HTTP 403/);
    assert.match(blocked.out, /disabled for this agent employee/);
    return blocked.out;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'switched-off-tool-refused');

  await say(page, `Past the daily cap (${DAILY_CAP} for this demo) the post is refused`);
  const used = await probe(employeeId);
  summary.employee.daily_action_count_before_cap_step = used.daily_action_count;
  const capped = await scriptStep('cap', 'post-alert.sh', 'Deploy 415 finished', deploysId, '#deploys');
  await terminal(page, 'Deploy job output', [runs.cap]);
  await check(page, `the daily cap is used up (${DAILY_CAP} of ${DAILY_CAP}) before this post`, async () => {
    assert.equal(used.daily_action_count, DAILY_CAP);
    return `${used.daily_action_count} of ${DAILY_CAP}`;
  });
  await check(page, 'past the daily cap the post is refused and the script says so (exit 1)', async () => {
    assert.equal(capped.exit, 1, capped.out);
    assert.match(capped.out, /Daily action limit reached/);
    return capped.out;
  });
  await page.waitForTimeout(HOLD_MS);
  await shot(page, 'daily-cap-refused');

  const inboxEnd = await api('GET', '/api/inbox?include_read=1', { token: ownerToken });
  summary.inbox.at_end = { items: inboxEnd.json?.items?.length ?? null, kinds: (inboxEnd.json?.items ?? []).map((i) => i.kind ?? i.type ?? null) };
  await check(page, 'only the allowed posts reached #deploys', async () => {
    await page.goto(`${web}/chat?space=${deploysId}`, { waitUntil: 'domcontentloaded' });
    await page.getByText(ALERT, { exact: true }).first().waitFor({ timeout: 60_000 });
    const body = await page.locator('body').innerText();
    for (const text of ['Deploy 413 finished', 'Deploy 414 finished', 'Deploy 415 finished', 'Roll back deploy 412']) {
      assert.equal(body.includes(text), false, `${text} reached the channel`);
    }
  });
} catch (error) {
  note('the journey ran to the end', false, hide(clean(error?.message ?? error)).slice(0, 400));
}

const video = page.video();
await context.close().catch(() => {});
if (video) {
  const target = path.join(videoDir, 'script-channel-alerts.webm');
  await video.saveAs(target);
  await video.delete().catch(() => {});
  const size = (await stat(target)).size;
  const seconds = await webmSeconds(target);
  summary.videos.push({ file: 'videos/script-channel-alerts.webm', megabytes: Number((size / 1024 / 1024).toFixed(2)), seconds: seconds === null ? null : Number(seconds.toFixed(1)), steps: stepNumber });
  note('video is under 10 MB', size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
  note(`video runs ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS} seconds`,
    seconds !== null && seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS,
    seconds === null ? 'the length could not be read from the file' : `${seconds.toFixed(1)} s`);
}
await browser.close().catch(() => {});
await database.end().catch(() => {});

// No saved file may contain the key: screenshots, scripts, logs and summary.
summary.passed = summary.checks.filter((c) => c.pass).length;
summary.failed = summary.checks.filter((c) => !c.pass).length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
if (employeeKey) {
  const found = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if ((await readFile(full)).includes(Buffer.from(employeeKey))) found.push(path.relative(output, full));
    }
  };
  await walk(output);
  note('the employee key appears in no saved file (shots, video, scripts, logs, summary)', found.length === 0, found.length ? `found in ${found.length} file(s)` : undefined);
} else {
  note('the employee key appears in no saved file (shots, video, scripts, logs, summary)', false, 'no key was issued');
}
summary.passed = summary.checks.filter((c) => c.pass).length;
summary.failed = summary.checks.filter((c) => !c.pass).length;
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(`${summary.passed} passed, ${summary.failed} failed`);
process.exit(failed > 0 ? 1 : 0);
