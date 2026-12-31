/**
 * Manager pulse and burnout alerts read only what their recipient can read.
 *
 * Both go to an owner or admin. Every count, pattern, line of alert text and
 * model prompt must come from content that recipient can read: spaces they
 * can read (readableSpaceSql), wiki pages they can read
 * (visibleWikiPageCondition) and tasks they can see (visibleTaskSql). A
 * private room, a DM and a group DM the recipient is not in, a private wiki
 * page and a restricted task contribute nothing, on the AI path and on the
 * fallback paths (model error, empty model reply). The shared people_patterns
 * rows are built from every message a person sent, so neither feature reads
 * them.
 *
 * Each case builds the readable content first, generates, then adds the
 * unreadable content and generates again: the second result, the stored alert
 * and the model prompt must be identical to the first.
 *
 * Real SQL and services; the model, org AI config and socket are mocked.
 * With DATABASE_URL and DEFT_TEST_DATABASE_URL set to the disposable database:
 * pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test \
 *   --test-concurrency=1 --test-force-exit test/pulse-burnout-visibility-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import pg from 'pg';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

type Mode = 'ai' | 'throw' | 'empty';
let mode: Mode = 'ai';
const calls: Array<{ task: string; content: string }> = [];
const config = { pulseBurnoutFixture: true };
const AI_PULSE = 'AI-PULSE-SUMMARY';
const AI_ALERT = 'AI-ALERT-TEXT';
// Every unreadable row carries this marker; no model prompt may contain it.
const HIDDEN = 'HIDDEN-CONTENT';

const deliveries: Array<{ orgId: string; userId: string; event: string; payload: unknown }> = [];
// Keep the real socket exports (other services import getIO and more); only
// capture emitToUser.
const actualSocket = await import('../src/socket.js');
mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: {
  ...actualSocket,
  emitToUser: (orgId: string, userId: string, event: string, payload: unknown) => {
    deliveries.push({ orgId, userId, event, payload });
  },
} });

const actualLlm = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  llm: async (params: { task: string; orgConfig: unknown; messages: Array<{ content: string }> }) => {
    assert.equal(params.orgConfig, config, 'the service uses the mocked org config');
    calls.push({ task: params.task, content: params.messages[0]!.content });
    if (params.task === 'classify') return { text: '0.5' };
    if (mode === 'throw') throw new Error('deliberate offline model');
    if (mode === 'empty') return { text: '' };
    return { text: params.task === 'reason' ? AI_PULSE : AI_ALERT };
  },
} });
const actualConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualConfig,
  getOrgAIConfig: async () => config,
} });

const { generateManagerPulse } = await import('../src/services/manager-pulse.js');
const { detectBurnout } = await import('../src/services/burnout-detector.js');
const { generateWeeklyDigest } = await import('../src/services/weekly-digest.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');
const { closeDb } = await import('../src/lib/db.js');
after(closeDb);

const DAY = 24 * 60 * 60 * 1000;

type Fixture = {
  c: pg.Client; org: string; project: string; taskNumber: number;
  owner: string; admin: string | null; subject: string; peer1: string; peer2: string;
  pub: string; joined: string; priv: string; social: string; dm: string; gdm: string;
};

async function withFixture(opts: { admin: boolean }, run: (f: Fixture) => Promise<void>) {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable database required');
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const f: Fixture = {
    c, org: randomUUID(), project: randomUUID(), taskNumber: 0,
    owner: randomUUID(), admin: opts.admin ? randomUUID() : null, subject: randomUUID(),
    peer1: randomUUID(), peer2: randomUUID(),
    pub: randomUUID(), joined: randomUUID(), priv: randomUUID(), social: randomUUID(),
    dm: randomUUID(), gdm: randomUUID(),
  };
  const people = [f.owner, f.admin, f.subject, f.peer1, f.peer2].filter((id): id is string => id !== null);
  const roomIds = [f.pub, f.joined, f.priv, f.social, f.dm, f.gdm];
  try {
    await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [f.org]);
    const roles: Array<[string | null, string, string]> = [
      [f.owner, 'owner', 'Pulse Owner'], [f.admin, 'admin', 'Pulse Admin'],
      [f.subject, 'member', 'Pulse Subject'], [f.peer1, 'member', 'Pulse Peer One'], [f.peer2, 'member', 'Pulse Peer Two'],
    ];
    for (const [id, role, name] of roles) {
      if (!id) continue;
      await c.query("INSERT INTO users(id,email,name,password_hash,email_verified,timezone) VALUES($1,$1||'@pulse-burnout.test',$2,'hash',true,'UTC')", [id, name]);
      await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)',
        [randomUUID(), f.org, id, role]);
    }
    // Readable by the owner: a public room they never joined, and a private room they joined.
    // Unreadable by the owner and the admin: a private room, a social-named private room, a DM and a group DM.
    const rooms: Array<[string, string, string, string[]]> = [
      [f.pub, 'public', `pulse-pub-${f.pub}`, [f.subject]],
      [f.joined, 'private', `pulse-joined-${f.joined}`, [f.subject, f.owner]],
      [f.priv, 'private', `pulse-priv-${f.priv}`, [f.subject, f.peer1]],
      [f.social, 'private', `random-${f.social}`, [f.subject, f.peer1]],
      [f.dm, 'dm', `pulse-dm-${f.dm}`, [f.subject, f.peer1]],
      [f.gdm, 'group_dm', `pulse-gdm-${f.gdm}`, [f.subject, f.peer1, f.peer2]],
    ];
    for (const [id, type, name, members] of rooms) {
      await c.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, f.org, name, type, f.subject]);
      for (const user of members) {
        await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
      }
    }
    await c.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)', [f.project, f.org, 'Pulse Burnout Project', 'PBV']);
    calls.length = 0;
    deliveries.length = 0;
    await run(f);
  } finally {
    // Only this fixture's rows, including when a red assertion interrupts the test.
    try {
      for (const table of ['notifications', 'burnout_alerts', 'team_health_snapshots', 'people_patterns', 'agent_nudges',
        'manager_settings', 'messages', 'wiki_pages']) {
        await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [f.org]);
      }
      await c.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [f.org]);
      await c.query('DELETE FROM tasks WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM projects WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [roomIds]);
      await c.query('DELETE FROM spaces WHERE id = ANY($1::text[])', [roomIds]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [f.org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [f.org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [people]);
    } finally { await c.end(); }
  }
}

/** 22:30 UTC on the day `daysAgo` days before today (the users' timezone is UTC). */
function lateNight(daysAgo: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, 22, 30)).toISOString();
}

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

async function message(f: Fixture, space: string, user: string, content: string, at: string) {
  await f.c.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,$5,$6)',
    [randomUUID(), f.org, space, user, content, at]);
}

async function task(f: Fixture, shape: { restricted?: boolean; status?: string; dueInDays?: number }) {
  f.taskNumber += 1;
  const due = shape.dueInDays === undefined ? null : new Date(Date.now() + shape.dueInDays * DAY).toISOString();
  await f.c.query(
    `INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by,due_date,metadata)
     VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8,$9)`,
    [randomUUID(), f.org, f.project, f.taskNumber, `${shape.restricted ? HIDDEN : 'VISIBLE'} task ${f.taskNumber}`,
      shape.status ?? 'todo', f.subject, due, shape.restricted ? { visibility: 'restricted' } : {}],
  );
}

async function wiki(f: Fixture, shape: {
  scope: 'org' | 'user'; author: string; createdDaysAgo: number; updatedDaysAgo?: number; commitmentFor?: string;
}) {
  const id = randomUUID();
  await f.c.query(
    `INSERT INTO wiki_pages(id,org_id,title,slug,content,type,scope,user_id,tags,referenced_user_ids,created_at,updated_at)
     VALUES($1,$2,$3,$1,$4,'decision',$5,$6,$7::text[],$8::text[],$9,$10)`,
    [id, f.org, `${shape.scope === 'org' ? 'VISIBLE' : HIDDEN} page ${id}`, `${shape.scope} fixture content`,
      shape.scope, shape.author, shape.commitmentFor ? ['commitment'] : [],
      shape.commitmentFor ? [shape.commitmentFor] : [],
      ago(shape.createdDaysAgo * DAY), ago((shape.updatedDaysAgo ?? shape.createdDaysAgo) * DAY)],
  );
}

/**
 * The shared people_patterns rows for the subject, with every field the two
 * features ever read set so that, if read, they would raise a warning.
 */
async function plantPatterns(f: Fixture) {
  const rows: Array<[string, object, object]> = [
    ['active_hours', { peak_hour: 23, baseline_sentiment: 0.95 }, { peak_hour: 10, late_night_days_per_14: 0 }],
    ['response_time', { current_avg_seconds: 10_000 }, { avg_seconds: 100 }],
    ['activity_trend', { current_score: 10 }, { score: 100 }],
  ];
  for (const [type, data, baseline] of rows) {
    await f.c.query(
      'INSERT INTO people_patterns(id,org_id,user_id,pattern_type,pattern_data,baseline_data) VALUES($1,$2,$3,$4,$5,$6)',
      [randomUUID(), f.org, f.subject, type, data, baseline],
    );
  }
}

function assertNoHiddenInPrompts(from: number) {
  for (const call of calls.slice(from)) {
    assert.ok(!call.content.includes(HIDDEN), `${mode}: no model prompt carries unreadable content`);
  }
}

// ─── Manager pulse ───────────────────────────────────────────────────────────

type Pulse = Awaited<ReturnType<typeof generateManagerPulse>>;

async function pulse(f: Fixture, recipient: string): Promise<{ result: Pulse; prompt: string }> {
  const before = calls.length;
  const result = await generateManagerPulse(recipient, f.org);
  const made = calls.slice(before);
  assert.equal(made.length, 1, 'the pulse reached the mocked model exactly once');
  assert.equal(made[0]!.task, 'reason');
  assertNoHiddenInPrompts(before);
  return { result, prompt: made[0]!.content };
}

function card(p: Pulse, userId: string) {
  const found = p.healthCards.find((c) => c.userId === userId);
  assert.ok(found, 'the member has a health card');
  return found;
}

/**
 * Strain every owner and admin can read (score 0.505): late nights on five
 * days (in the public room, or alternating with the owner's joined room),
 * 16 unrestricted tasks due soon, five stalled org commitments and an
 * org-page authorship spike.
 */
async function seedReadableStrain(f: Fixture, opts: { publicOnly: boolean }) {
  for (let day = 1; day <= 5; day++) {
    await message(f, opts.publicOnly || day % 2 ? f.pub : f.joined, f.subject, 'VISIBLE late night', lateNight(day));
  }
  for (let i = 0; i < 16; i++) await task(f, { dueInDays: 5 });
  for (let i = 0; i < 5; i++) {
    await wiki(f, { scope: 'org', author: f.peer1, createdDaysAgo: 70, updatedDaysAgo: 35, commitmentFor: f.subject });
  }
  for (let i = 0; i < 4; i++) await wiki(f, { scope: 'org', author: f.subject, createdDaysAgo: 2 });
  await wiki(f, { scope: 'org', author: f.subject, createdDaysAgo: 45 });
}

async function seedReadablePulse(f: Fixture) {
  await message(f, f.pub, f.subject, 'VISIBLE public room update', ago(60 * 60 * 1000));
  await message(f, f.joined, f.subject, 'VISIBLE joined room update', ago(2 * 60 * 60 * 1000));
  await task(f, { status: 'in_progress' });
}

async function seedUnreadablePulse(f: Fixture) {
  for (const room of [f.priv, f.social, f.dm, f.gdm]) {
    await message(f, room, f.subject, `${HIDDEN} subject message`, ago(60 * 60 * 1000));
  }
  await message(f, f.dm, f.peer1, `${HIDDEN} peer reply`, ago(30 * 60 * 1000));
  await message(f, f.gdm, f.peer2, `${HIDDEN} peer group reply`, ago(30 * 60 * 1000));
  // Restricted, in flight and overdue: would raise the workload and overdue counts.
  for (let i = 0; i < 8; i++) await task(f, { restricted: true, status: 'in_progress', dueInDays: -3 });
  await task(f, { restricted: true, status: 'done' });
  await plantPatterns(f);
}

test('manager pulse: cards come in name order, then user id, on every run', { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture({ admin: false }, async (f) => {
    const run = randomUUID();
    // Neither the ids (miras, alex, zed) nor the inserts (zed, alex, miras from
    // the last id back) follow the order the cards must come in. Six people
    // share a name, so an order that ignores the id cannot match by luck.
    const zed = `9-zed-${run}`;
    const alex = `8-alex-${run}`;
    const miras = [1, 2, 3, 4, 5, 6].map((n) => `${n}-mira-${run}`);
    const added: Array<[string, string]> = [
      [zed, 'Zed Order'], [alex, 'Alex Order'],
      ...[...miras].reverse().map((id): [string, string] => [id, 'Mira Order']),
    ];
    try {
      for (const [id, name] of added) {
        await f.c.query("INSERT INTO users(id,email,name,password_hash,email_verified,timezone) VALUES($1,$1||'@pulse-burnout.test',$2,'hash',true,'UTC')", [id, name]);
        await f.c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)",
          [randomUUID(), f.org, id]);
      }
      const expected = [alex, ...miras, f.peer1, f.peer2, f.subject, zed];

      const first = await pulse(f, f.owner);
      const second = await pulse(f, f.owner);

      assert.deepEqual(first.result.healthCards.map((c) => c.userId), expected);
      assert.deepEqual(second.result.healthCards.map((c) => c.userId), expected);
      assert.equal(second.prompt, first.prompt, 'the model reads the cards in the same order');
    } finally {
      const ids = added.map(([id]) => id);
      await f.c.query('DELETE FROM org_members WHERE user_id = ANY($1::text[])', [ids]);
      await f.c.query('DELETE FROM users WHERE id = ANY($1::text[])', [ids]);
    }
  });
});

for (const path of ['ai', 'throw', 'empty'] as const) {
  const check = (name: string, opts: { admin: boolean }, run: (f: Fixture) => Promise<void>) =>
    test(`pulse/burnout visibility ${path}: ${name}`, { concurrency: false }, async () => {
      mode = path;
      await withFixture(opts, run);
    });

  check('manager pulse counts only what each owner or admin can read', { admin: true }, async (f) => {
    await seedReadablePulse(f);
    const owner1 = await pulse(f, f.owner);
    const admin1 = await pulse(f, f.admin!);

    // Positive controls: readable content still counts, for each recipient's own view.
    const ownerCard = card(owner1.result, f.subject);
    assert.equal(ownerCard.messageCount, 2, 'owner: public room + joined private room');
    assert.equal(ownerCard.activeTasks, 1);
    assert.equal(ownerCard.overdueTasks, 0);
    assert.equal(ownerCard.status, 'green');
    assert.equal(ownerCard.insight, 'On track — normal activity levels');
    assert.equal(card(admin1.result, f.subject).messageCount, 1, 'admin: public room only, not the owner\'s room');
    assert.equal(card(owner1.result, f.peer1).messageCount, 0);
    assert.ok(owner1.prompt.includes('"messageCount": 2'), 'the model sees the readable count');

    await seedUnreadablePulse(f);
    const owner2 = await pulse(f, f.owner);
    const admin2 = await pulse(f, f.admin!);

    for (const [label, first, second] of [['owner', owner1, owner2], ['admin', admin1, admin2]] as const) {
      assert.deepEqual(second.result, first.result, `${path}/${label}: unreadable content changes no card, action, win or summary`);
      assert.equal(second.prompt, first.prompt, `${path}/${label}: the model prompt is unchanged`);
    }
    if (path === 'ai') {
      assert.equal(owner2.result.summary, AI_PULSE);
    } else {
      assert.equal(owner2.result.summary, 'Team pulse: 1 on track, 3 need attention, 0 critical.',
        `${path}: the fallback summary is built from the readable cards`);
    }
  });

  // ─── Burnout ───────────────────────────────────────────────────────────────

  check('burnout: strain visible only in unreadable content raises no alert', { admin: false }, async (f) => {
    // Late-night activity on six days, all in rooms the owner is not in.
    const rooms = [f.priv, f.dm, f.gdm];
    for (let day = 1; day <= 6; day++) {
      await message(f, rooms[day % rooms.length]!, f.subject, `${HIDDEN} late night`, lateNight(day));
    }
    // A social room the owner is not in: busy 15–29 days ago, silent since.
    for (let day = 15; day < 30; day++) await message(f, f.social, f.subject, `${HIDDEN} social`, ago(day * DAY));
    for (let i = 0; i < 16; i++) await task(f, { restricted: true, dueInDays: 5 });
    for (let i = 0; i < 5; i++) {
      await wiki(f, { scope: 'user', author: f.subject, createdDaysAgo: 70, updatedDaysAgo: 35, commitmentFor: f.subject });
    }
    for (let i = 0; i < 4; i++) await wiki(f, { scope: 'user', author: f.subject, createdDaysAgo: 2 });
    await wiki(f, { scope: 'user', author: f.subject, createdDaysAgo: 45 });
    await plantPatterns(f);

    const before = calls.length;
    await detectBurnout(f.org);
    assertNoHiddenInPrompts(before);
    assert.equal(calls.slice(before).filter((c) => c.task === 'summarize').length, 0, 'no alert prompt was built');
    const alerts = await f.c.query('SELECT 1 FROM burnout_alerts WHERE org_id = $1', [f.org]);
    assert.equal(alerts.rowCount, 0, 'no burnout alert stored');
    const notes = await f.c.query('SELECT 1 FROM notifications WHERE org_id = $1', [f.org]);
    assert.equal(notes.rowCount, 0, 'no notification sent');
    assert.equal(deliveries.filter((d) => d.orgId === f.org).length, 0, 'nothing emitted');
    const scored = await f.c.query(
      "SELECT 1 FROM people_patterns WHERE org_id = $1 AND user_id = $2 AND pattern_data ? 'burnout_score'", [f.org, f.subject]);
    assert.equal(scored.rowCount, 0, 'no strain score recorded');
  });

  check('burnout: readable strain alerts the owner, unreadable content changes nothing', { admin: false }, async (f) => {
    // Readable: score 0.225 + 0.10 + 0.09 + 0.09 = 0.505.
    await seedReadableStrain(f, { publicOnly: false });

    const run = async () => {
      const before = calls.length;
      await detectBurnout(f.org);
      assertNoHiddenInPrompts(before);
      const prompts = calls.slice(before).filter((c) => c.task === 'summarize').map((c) => c.content);
      const alerts = await f.c.query('SELECT user_id, alerted_to, signals, confidence FROM burnout_alerts WHERE org_id = $1', [f.org]);
      const notes = await f.c.query('SELECT id, user_id, title, body, metadata FROM notifications WHERE org_id = $1', [f.org]);
      assert.equal(notes.rows.length, 1);
      const { id, ...note } = notes.rows[0]!;
      assert.ok(typeof id === 'string' && id.length > 0);
      assert.equal(note.user_id, f.owner);

      // Each run inserts a fresh row. Check its full delivery before comparing content across runs.
      const emitted = deliveries.filter((d) => d.orgId === f.org).map(({ payload, ...to }) => {
        const { id: sent, user_id, type, title, body } = payload as Record<string, unknown>;
        return { ...to, payload: { id: sent, user_id, type, title, body } };
      });
      assert.deepEqual(emitted, [{
        orgId: f.org,
        userId: f.owner,
        event: 'notification:new',
        payload: { id, user_id: note.user_id, type: 'system', title: note.title, body: note.body },
      }], `${path}: only the owner receives the saved notification`);
      return { prompts, alerts: alerts.rows, note };
    };

    const first = await run();
    assert.equal(first.prompts.length, 1, 'one alert prompt');
    assert.equal(first.alerts.length, 1, 'one alert stored');
    const alert = first.alerts[0]!;
    assert.equal(alert.user_id, f.subject);
    assert.equal(alert.alerted_to, f.owner);
    const signal = (name: string) => (alert.signals as Array<{ name: string; detected: boolean; detail: any }>)
      .find((s) => s.name === name)!;
    assert.deepEqual(signal('overwork'), {
      name: 'overwork', weight: 0.225, detected: true,
      detail: '5 days with late-night activity (after 10 PM) in the last 14 days',
    });
    assert.equal(signal('task_overload').detail.active_due_soon_count, 16);
    assert.equal(signal('stalled_commitments').detail.stalled_count, 5);
    assert.equal(signal('authorship_overload').detail.recent_14d, 4);
    assert.equal(signal('social_withdrawal').detected, false);
    for (const name of ['working_hours_shift', 'declining_sentiment', 'response_time_degradation']) {
      assert.equal(signal(name).detected, false, `${name} reads no shared pattern`);
    }
    if (path === 'ai') {
      assert.equal(first.note.body, AI_ALERT);
    } else {
      assert.ok(first.note.body.startsWith('Pulse Subject is showing changes in work patterns'),
        `${path}: the fallback alert is written from the readable signals`);
      assert.ok(first.note.body.includes('5 days with late-night activity'));
    }

    await f.c.query('DELETE FROM burnout_alerts WHERE org_id = $1', [f.org]);
    await f.c.query('DELETE FROM notifications WHERE org_id = $1', [f.org]);
    deliveries.length = 0;

    // Unreadable: three more late nights, a silent social room, restricted
    // tasks, private commitments and private pages, and the shared patterns.
    const hiddenRooms = [f.priv, f.dm, f.gdm];
    for (let day = 6; day <= 8; day++) {
      await message(f, hiddenRooms[day % hiddenRooms.length]!, f.subject, `${HIDDEN} late night`, lateNight(day));
    }
    for (let day = 15; day < 30; day++) await message(f, f.social, f.subject, `${HIDDEN} social`, ago(day * DAY));
    for (let i = 0; i < 3; i++) await task(f, { restricted: true, dueInDays: 5 });
    for (let i = 0; i < 3; i++) {
      await wiki(f, { scope: 'user', author: f.peer1, createdDaysAgo: 70, updatedDaysAgo: 35, commitmentFor: f.subject });
    }
    for (let i = 0; i < 6; i++) await wiki(f, { scope: 'user', author: f.subject, createdDaysAgo: 2 });
    await plantPatterns(f);

    const second = await run();
    assert.deepEqual(second.prompts, first.prompts, `${path}: the alert prompt is unchanged`);
    assert.deepEqual(second.alerts, first.alerts, `${path}: the stored signals and score are unchanged`);
    assert.deepEqual(second.note, first.note, `${path}: the alert text is unchanged`);
  });
}

test('burnout: a person who never chose a time zone has the workspace\'s', { concurrency: false }, async () => {
  mode = 'ai';
  for (const [timezone, late] of [['UTC', true], ['Europe/Paris', false]] as const) {
    await withFixture({ admin: false }, async (f) => {
      await seedReadableStrain(f, { publicOnly: true });
      // 13:30 UTC: 22:30 in Tokyo, and the afternoon in Paris.
      await f.c.query("UPDATE messages SET created_at = created_at - interval '9 hours' WHERE org_id = $1", [f.org]);
      await f.c.query("UPDATE orgs SET timezone = 'Asia/Tokyo' WHERE id = $1", [f.org]);
      await f.c.query('UPDATE users SET timezone = $2 WHERE id = $1', [f.subject, timezone]);
      await detectBurnout(f.org);
      const alerts = await f.c.query('SELECT signals FROM burnout_alerts WHERE org_id = $1 AND user_id = $2', [f.org, f.subject]);
      assert.equal(alerts.rowCount, late ? 1 : 0, timezone);
      if (late) assert.equal(alerts.rows[0]!.signals.find((s: any) => s.name === 'overwork').detected, true);
    });
  }
});

test('pulse/burnout visibility: a score below the alert threshold is stored nowhere', { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture({ admin: false }, async (f) => {
    // 0.225 (late nights in the public room) + 0.09 (stalled commitments the
    // owner wrote privately about the subject, which the subject cannot read)
    // = 0.315: tracked before this fix in the subject's own activity_trend
    // pattern, which their dashboard returns.
    for (let day = 1; day <= 5; day++) await message(f, f.pub, f.subject, 'VISIBLE late night', lateNight(day));
    for (let i = 0; i < 5; i++) {
      await wiki(f, { scope: 'user', author: f.owner, createdDaysAgo: 70, updatedDaysAgo: 35, commitmentFor: f.subject });
    }
    await detectBurnout(f.org);
    const patterns = await f.c.query('SELECT pattern_type FROM people_patterns WHERE org_id = $1', [f.org]);
    assert.equal(patterns.rowCount, 0, 'no strain score written into any shared pattern');
    const alerts = await f.c.query('SELECT 1 FROM burnout_alerts WHERE org_id = $1', [f.org]);
    assert.equal(alerts.rowCount, 0, 'below the threshold: no alert');
  });
});

test('pulse/burnout visibility: a stored alert reaches only its own recipient', { concurrency: false }, async () => {
  mode = 'ai';
  await withFixture({ admin: true }, async (f) => {
    await seedReadableStrain(f, { publicOnly: true });
    await detectBurnout(f.org);
    const alerts = await f.c.query('SELECT user_id, alerted_to FROM burnout_alerts WHERE org_id = $1', [f.org]);
    assert.equal(alerts.rowCount, 1, 'one alert, for one owner or admin');
    const recipient = alerts.rows[0]!.alerted_to as string;
    assert.ok([f.owner, f.admin].includes(recipient));
    const other = recipient === f.owner ? f.admin! : f.owner;

    // The Defty tool: only the recipient's own alerts.
    const risks = async (user: string) =>
      (await executeToolCall('get_burnout_risks', {}, f.org, user)).result as { count: number; alerts: Array<{ person: string }> };
    assert.equal((await risks(recipient)).count, 1, 'the recipient sees their alert');
    assert.deepEqual((await risks(recipient)).alerts.map((a) => a.person), ['Pulse Subject']);
    assert.equal((await risks(other)).count, 0, "the other manager sees no alert built from the recipient's view");

    // The weekly digest's model input: only the recipient's own alerts.
    const digestAlerts = async (user: string) => {
      const before = calls.length;
      await generateWeeklyDigest(user, f.org);
      const made = calls.slice(before);
      assert.equal(made.length, 1, 'the digest reached the mocked model once');
      const content = made[0]!.content;
      const data = JSON.parse(content.slice(content.indexOf('{'))) as { risks: { burnout_alerts: Array<{ person: string }> } };
      return data.risks.burnout_alerts.map((a) => a.person);
    };
    assert.deepEqual(await digestAlerts(recipient), ['Pulse Subject']);
    assert.deepEqual(await digestAlerts(other), [], "the other manager's digest carries no alert");
  });
});
