// Blind hostile tests: a merged PR closes the tasks its title, body OR head branch names.
// Spec: only todo/in_progress/in_review close, one attribution comment each, only on the change into
// merged (a re-sync never closes again), never done/cancelled, never another org's tasks.
// Needs DEFT_TEST_DATABASE_URL (a disposable database); skips without one.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const stamp = `ghbb${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const orgA = randomUUID();
const orgB = randomUUID();
const userA = randomUUID();
const userB = randomUUID();
const acctA = randomUUID();
const token = `tok-${stamp}`;
const repo = `acme/${stamp}`;
const projects = { refA: randomUUID(), opsA: randomUUID(), refB: randomUUID(), beeB: randomUUID() };
/** Task ids by label, e.g. 'A:REF-12'. */
const taskIds: Record<string, string> = {};

let client: pg.Client | undefined;
let seeded = false;
let closeTasksForMergedPR: (input: any) => Promise<{ closed_task_ids: string[]; matched_refs: Array<{ prefix: string; number: number }> }>;
let syncGitHubForUser: (accountId: string, options?: { orgId?: string }) => Promise<unknown>;
let closeDb: (() => Promise<void>) | undefined;

/** What the stand-in GitHub returns for the repo's pulls. */
let pulls: any[] = [];

async function insertTask(org: string, projectId: string, label: string, number: number, status: string, createdBy: string) {
  const id = randomUUID();
  await client!.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, is_deleted)
     VALUES ($1,$2,$3,$4,$5,$6,'p2',$7,false)`,
    [id, org, projectId, number, `${stamp} ${label}`, status, createdBy],
  );
  taskIds[label] = id;
}

async function status(label: string): Promise<string> {
  return (await client!.query('SELECT status FROM tasks WHERE id=$1', [taskIds[label]])).rows[0].status;
}
async function comments(label: string): Promise<string[]> {
  return (await client!.query('SELECT content FROM task_comments WHERE task_id=$1 ORDER BY created_at', [taskIds[label]])).rows
    .map((r) => r.content as string);
}
async function activity(label: string): Promise<Array<{ old_value: string; new_value: string }>> {
  return (await client!.query(
    `SELECT old_value, new_value FROM task_activity WHERE task_id=$1 AND field='status' ORDER BY created_at`, [taskIds[label]],
  )).rows;
}
async function setStatus(label: string, value: string) {
  await client!.query('UPDATE tasks SET status=$2 WHERE id=$1', [taskIds[label], value]);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  ({ closeTasksForMergedPR, syncGitHubForUser } = await import('../src/workers/github-sync.js') as any);
  ({ closeDb } = await import('../src/lib/db.js'));
  const { encrypt } = await import('../src/lib/encryption.js');

  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3),($4,$5,$6)',
    [orgA, `${stamp} A`, `${stamp}-a`, orgB, `${stamp} B`, `${stamp}-b`]);
  seeded = true;
  await client.query(
    "INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Blind A','human',false),($3,$4,'Blind B','human',false)",
    [userA, `${stamp}-a@example.test`, userB, `${stamp}-b@example.test`],
  );
  await client.query(
    "INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'owner'),($4,$5,$6,'owner')",
    [randomUUID(), orgA, userA, randomUUID(), orgB, userB],
  );
  // The same key REF in both orgs; OPS in org A; BEE only in org B.
  for (const [id, org, prefix, lead] of [
    [projects.refA, orgA, 'REF', userA], [projects.opsA, orgA, 'OPS', userA],
    [projects.refB, orgB, 'REF', userB], [projects.beeB, orgB, 'BEE', userB],
  ] as const) {
    await client.query(
      'INSERT INTO projects(id,org_id,name,prefix,lead_id,task_counter) VALUES($1,$2,$3,$4,$5,0)',
      [id, org, `${stamp} ${prefix}`, prefix, lead],
    );
  }
  const a = (label: string, n: number, s: string, project = projects.refA) => insertTask(orgA, project, `A:${label}`, n, s, userA);
  await a('REF-12', 12, 'todo');
  await a('REF-13', 13, 'in_progress');
  await a('REF-14', 14, 'in_review');
  await a('REF-15', 15, 'done');
  await a('REF-16', 16, 'cancelled');
  await a('REF-17', 17, 'todo');
  await a('REF-18', 18, 'backlog');
  await a('REF-20', 20, 'todo');
  await a('REF-21', 21, 'todo');
  await a('REF-22', 22, 'in_progress');
  await a('REF-23', 23, 'todo');
  await a('OPS-12', 12, 'todo', projects.opsA);
  await insertTask(orgB, projects.refB, 'B:REF-12', 12, 'todo', userB);
  await insertTask(orgB, projects.refB, 'B:REF-20', 20, 'todo', userB);
  await insertTask(orgB, projects.beeB, 'B:BEE-1', 1, 'todo', userB);

  await client.query(
    "INSERT INTO connected_accounts(id,org_id,user_id,provider,access_token_encrypted) VALUES($1,$2,$3,'github',$4)",
    [acctA, orgA, userA, encrypt(token)],
  );

  mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    if (auth !== `token ${token}`) return new Response('{}', { status: 401 });
    const href = String(input);
    if (href.includes('/user/repos')) return new Response(JSON.stringify([{ full_name: repo }]));
    if (href.includes(`/repos/${repo}/pulls`)) return new Response(JSON.stringify(pulls));
    return new Response('[]', { status: 404 });
  });
});

after(async () => {
  mock.restoreAll();
  try {
    if (seeded && client) {
      const ids = Object.values(taskIds);
      await client.query('DELETE FROM task_comments WHERE task_id = ANY($1::text[])', [ids]);
      await client.query('DELETE FROM task_activity WHERE task_id = ANY($1::text[])', [ids]);
      await client.query('DELETE FROM tasks WHERE id = ANY($1::text[])', [ids]);
      await client.query('DELETE FROM events WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM job_queue WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM connected_accounts WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM projects WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[orgA, orgB]]);
      await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[userA, userB]]);
    }
  } finally {
    await client?.end();
    await closeDb?.();
  }
});

const pr = (n: number, extra: Record<string, unknown> = {}) => ({
  org_id: orgA, pr_number: n, title: 'No key here', body: null, url: `https://example.invalid/pr/${n}`, ...extra,
});

test('blind: the head branch alone closes its task, with one comment and one activity row; another org is untouched', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const result = await closeTasksForMergedPR(pr(401, { title: 'Repaint the hull', head_branch: 'feature/REF-12-repaint-the-hull' }));
  assert.deepEqual(result.matched_refs, [{ prefix: 'REF', number: 12 }]);
  assert.deepEqual(result.closed_task_ids, [taskIds['A:REF-12']]);
  assert.equal(await status('A:REF-12'), 'done');
  const notes = await comments('A:REF-12');
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /#401/);
  assert.deepEqual((await activity('A:REF-12')).map((r) => [r.old_value, r.new_value]), [['todo', 'done']]);
  // Org B has REF-12 too: it must not move.
  assert.equal(await status('B:REF-12'), 'todo');
  assert.deepEqual(await comments('B:REF-12'), []);
  // OPS-12 shares the number, not the key.
  assert.equal(await status('A:OPS-12'), 'todo');
});

test('blind: a head branch naming a done or cancelled task changes nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [n, branch] of [[402, 'REF-15-already-done'], [403, 'feature/REF-16-cancelled']] as const) {
    const result = await closeTasksForMergedPR(pr(n, { head_branch: branch }));
    assert.deepEqual(result.closed_task_ids, [], branch);
  }
  assert.equal(await status('A:REF-15'), 'done');
  assert.equal(await status('A:REF-16'), 'cancelled');
  assert.deepEqual(await comments('A:REF-15'), []);
  assert.deepEqual(await comments('A:REF-16'), []);
  assert.deepEqual(await activity('A:REF-15'), []);
});

test('blind: a head branch naming a backlog task does not close it (only todo, in_progress, in_review)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const result = await closeTasksForMergedPR(pr(404, { head_branch: 'REF-18-backlog-item' }));
  assert.deepEqual(result.closed_task_ids, []);
  assert.equal(await status('A:REF-18'), 'backlog');
  assert.deepEqual(await comments('A:REF-18'), []);
});

test("blind: a head branch naming another org's key closes nothing anywhere", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const result = await closeTasksForMergedPR(pr(405, { head_branch: 'BEE-1-other-org' }));
  assert.deepEqual(result.closed_task_ids, []);
  assert.equal(await status('B:BEE-1'), 'todo');
  assert.deepEqual(await comments('B:BEE-1'), []);
});

test('a merged pull request that closes a repeating task makes the next one, once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await insertTask(orgA, projects.opsA, 'A:OPS-30', 30, 'in_progress', userA);
  const source = taskIds['A:OPS-30'];
  await client!.query("UPDATE tasks SET recurrence='weekly', due_date='2027-01-05', assignee_id=$2 WHERE id=$1", [source, userA]);
  await client!.query('UPDATE projects SET task_counter=30 WHERE id=$1', [projects.opsA]);
  const result = await closeTasksForMergedPR(pr(430, { title: 'Closes OPS-30' }));
  assert.deepEqual(result.closed_task_ids, [source]);
  const copies = async () => (await client!.query(
    "SELECT id, status, assignee_id, to_char(due_date, 'YYYY-MM-DD') AS due FROM tasks WHERE recurrence_source_id=$1", [source])).rows;
  const made = await copies();
  made.forEach((row, index) => { taskIds[`A:OPS-30 next ${index}`] = row.id; });
  assert.deepEqual(made.map((row) => [row.status, row.assignee_id, row.due]), [['todo', userA, '2027-01-12']]);
  await closeTasksForMergedPR(pr(430, { title: 'Closes OPS-30' }));
  assert.equal((await copies()).length, 1);
});

test('blind: a null or missing head ref is harmless', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const head of [null, undefined, '']) {
    const result = await closeTasksForMergedPR(pr(406, { head_branch: head }));
    assert.deepEqual(result.matched_refs, [], String(head));
    assert.deepEqual(result.closed_task_ids, [], String(head));
  }
  // A null head with a key in the title still closes from the title.
  const titled = await closeTasksForMergedPR(pr(407, { title: 'Fix REF-13', head_branch: null }));
  assert.deepEqual(titled.closed_task_ids, [taskIds['A:REF-13']]);
  assert.equal(await status('A:REF-13'), 'done');
});

test('blind: a branch naming two tasks closes both; the same task in title and branch gets one comment', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const two = await closeTasksForMergedPR(pr(408, { head_branch: 'REF-14-and-OPS-12' }));
  assert.deepEqual(new Set(two.closed_task_ids), new Set([taskIds['A:REF-14'], taskIds['A:OPS-12']]));
  assert.equal(await status('A:REF-14'), 'done');
  assert.equal(await status('A:OPS-12'), 'done');

  const same = await closeTasksForMergedPR(pr(409, { title: 'REF-17 tidy', body: 'Closes REF-17', head_branch: 'feature/REF-17-tidy' }));
  assert.deepEqual(same.matched_refs, [{ prefix: 'REF', number: 17 }]);
  assert.deepEqual(same.closed_task_ids, [taskIds['A:REF-17']]);
  assert.equal((await comments('A:REF-17')).length, 1);
  assert.equal((await activity('A:REF-17')).length, 1);

  // Running the same PR again writes nothing more.
  const again = await closeTasksForMergedPR(pr(409, { title: 'REF-17 tidy', body: 'Closes REF-17', head_branch: 'feature/REF-17-tidy' }));
  assert.deepEqual(again.closed_task_ids, []);
  assert.equal((await comments('A:REF-17')).length, 1);
});

test('blind: the sync closes from the head branch only on the change into merged, and never again', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const now = () => new Date().toISOString();
  const base = (n: number, extra: Record<string, unknown>) => ({
    number: n, title: 'Ship the thing', body: null, html_url: `https://example.invalid/pr/${n}`,
    user: { login: 'dev' }, created_at: now(), updated_at: now(), ...extra,
  });

  // 1. Open PR from a "Copy branch name" branch: nothing closes.
  pulls = [base(501, { state: 'open', merged_at: null, head: { ref: 'feature/REF-20-ship-the-thing' } })];
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal(await status('A:REF-20'), 'todo', 'an open PR closes nothing');

  // 2. The PR merges: the branch closes REF-20 in org A only.
  pulls = [base(501, { state: 'closed', merged_at: now(), head: { ref: 'feature/REF-20-ship-the-thing' } })];
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal(await status('A:REF-20'), 'done');
  assert.equal((await comments('A:REF-20')).length, 1);
  assert.equal(await status('B:REF-20'), 'todo', "the other org's REF-20 stays open");

  // 3. Re-syncs of the merged PR never close again, even after the task was reopened.
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal((await comments('A:REF-20')).length, 1);
  await setStatus('A:REF-20', 'todo');
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal(await status('A:REF-20'), 'todo', 'a re-sync of an already merged PR does not close a reopened task');
  assert.equal((await comments('A:REF-20')).length, 1);

  // 4. First seen already merged: a null head (deleted fork) and a head with a null ref don't break the run,
  //    and a branch-only key still closes on that first sight.
  pulls = [
    base(502, { state: 'closed', merged_at: now(), head: null, title: 'Fix REF-21' }),
    base(503, { state: 'closed', merged_at: now(), head: { ref: null } }),
    base(504, { state: 'closed', merged_at: now(), head: { ref: 'REF-22-first-sight' } }),
    base(505, { state: 'closed', merged_at: null, head: { ref: 'REF-23-closed-not-merged' } }),
  ];
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal(await status('A:REF-21'), 'done');
  assert.equal(await status('A:REF-22'), 'done');
  assert.equal(await status('A:REF-23'), 'todo', 'a PR closed without merging closes nothing');
  assert.equal((await comments('A:REF-22')).length, 1);
  assert.deepEqual((await activity('A:REF-22')).map((r) => [r.old_value, r.new_value]), [['in_progress', 'done']]);

  // 5. Same again: nothing more.
  await setStatus('A:REF-22', 'in_progress');
  await syncGitHubForUser(acctA, { orgId: orgA });
  assert.equal(await status('A:REF-22'), 'in_progress');
  assert.equal((await comments('A:REF-22')).length, 1);
});
