// "Send to a web address" of a task rule (lib/task-rule-web-sends.ts): what it
// sends, to where, for whom, how often it tries, and who may see or change it.
// The network is a local server that stands in for a public address.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-rule-web-send-db.test.ts
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { postPublicHttps, publicFetchDeps } from '../src/lib/public-http-fetch.js';
import { deliverWebSend, WEB_SEND_RETRY_MS } from '../src/lib/task-rule-web-sends.js';
import { _setWorkspaceLimitsForTest, DEFAULT_WORKSPACE_LIMITS, takeOutgoingRequest } from '../src/lib/workspace-limits.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { workflowRoutes } from '../src/routes/workflows.js';
import { taskRulesWorkspace } from './fixtures/task-rules-workspace.js';

let w: Awaited<ReturnType<typeof taskRulesWorkspace>>;
let server: Server;
const got: Array<{ path: string; headers: IncomingHttpHeaders; body: string }> = [];
const asked: Array<{ hostname: unknown; servername: unknown; port: unknown }> = [];
let answers: Array<number | 'hang' | 'drop'> = [];
let addresses: Array<{ address: string; family: number }> = [];
const real = { ...publicFetchDeps };
const ADDRESS = 'https://hooks.example.com/deft?key=abc';
const PUBLIC = [{ address: '93.184.216.34', family: 4 }];

before(async () => {
  w = await taskRulesWorkspace();
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      got.push({ path: req.url!, headers: req.headers, body });
      const answer = answers.length > 1 ? answers.shift()! : answers[0] ?? 200;
      if (answer === 'hang') return;
      if (answer === 'drop') return void req.socket.destroy();
      res.writeHead(answer, answer === 302 ? { location: 'https://elsewhere.example.com/' } : {});
      res.end('private words of the answer');
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  publicFetchDeps.lookup = async () => addresses;
  publicFetchDeps.request = (_protocol, options) => {
    asked.push({ hostname: options.hostname, servername: options.servername, port: options.port });
    const { servername: _name, ...rest } = options;
    return httpRequest({ ...rest, hostname: '127.0.0.1', family: 4, port: (server.address() as AddressInfo).port });
  };
});
after(async () => {
  Object.assign(publicFetchDeps, real);
  server.closeAllConnections();
  server.close();
  await w.clearRules();
  await w.end();
  await closeDb();
});
beforeEach(async () => { await w.clearRules(); got.length = 0; asked.length = 0; answers = [200]; addresses = PUBLIC; });

const as = (who: string, orgId?: string) => w.as(who, { '/api/workflows': workflowRoutes, '/api/tasks': taskRoutes }, orgId);
async function ruleWithAddress(fields: Record<string, unknown> = {}, who = w.P.admin) {
  const made = await (await as(who))('POST', '/api/workflows', {
    name: 'Tell the shop', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'send_to_address', action_config: {}, web_address: ADDRESS, ...fields,
  });
  assert.equal(made.status, 201, made.text);
  return made.body as { id: string; web_address_secret: string; web_address: { url: string; stopped: string | null } };
}
const close = async (task: string, who = w.P.member) => {
  const res = await (await as(who))('PATCH', `/api/tasks/${task}`, { status: 'done' });
  assert.equal(res.status, 200, res.text);
  await w.drain('workflow-execute');
};
const deliver = () => w.drain('task-rule-web-send', 'web-sends');
const dueNow = () => w.q(`UPDATE job_queue SET run_at = now() WHERE org_id = $1 AND name = 'task-rule-web-send' AND status = 'pending'`, [w.org]);
const sends = (rule: string) => w.q('SELECT * FROM workflow_web_sends WHERE rule_id = $1 ORDER BY created_at, id', [rule]);
const settings = async (rule: string) => (await w.q('SELECT * FROM workflow_rule_settings WHERE rule_id = $1', [rule]))[0];
const outcome = (row: any) => [row.status, row.attempts, row.response_status, row.reason];

test('it posts one signed message with only the agreed facts of the task', async () => {
  const rule = await ruleWithAddress();
  const task = await w.task({ status: 'in_progress', title: 'Paint the door', description: 'A secret plan', priority: 'p1', due_date: '2027-03-01', assignee_id: w.P.member });
  await w.q(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [task, w.P.second]);
  await w.q(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, 'A private remark')`, [w.org, task, w.P.member]);
  await close(task);
  assert.equal(await deliver(), 1);
  assert.equal(got.length, 1);
  const { path, headers, body } = got[0]!;
  const [row] = await sends(rule.id);
  assert.equal(path, '/deft?key=abc');
  assert.equal(headers.host, 'hooks.example.com');
  const [{ key }] = await w.q(`SELECT 'RUL-' || number AS key FROM tasks WHERE id = $1`, [task]) as [{ key: string }];
  const message = JSON.parse(body);
  assert.deepEqual({ ...message, task: { ...message.task, url: new URL(message.task.url).pathname + new URL(message.task.url).search } }, {
    id: row.event_id, kind: 'task.status_changed', time: row.event_at.toISOString(),
    task: { key, title: 'Paint the door', status: 'done', priority: 'p1', due_date: '2027-03-01', assignees: ['Mo Member', 'Sam Second'], project: 'Launch', url: `/tasks?task=${key}` },
  });
  assert.doesNotMatch(body, /secret plan|private remark|@rules\.test/);
  const time = headers['x-deft-webhook-timestamp'] as string;
  assert.ok(Math.abs(Number(time) - Date.now() / 1000) < 30);
  assert.equal(headers['x-deft-webhook-signature'], `sha256=${createHmac('sha256', rule.web_address_secret).update(`${time}.${body}`).digest('hex')}`);
  assert.equal(headers['x-deft-webhook-id'], row.event_id);
  assert.deepEqual(outcome(row), ['sent', 1, 200, null]);
  assert.deepEqual(asked, [{ hostname: '93.184.216.34', servername: 'hooks.example.com', port: 443 }]);
});

test('no answer, a 429 and a 5xx are tried again, five times in about an hour, with the same id', async () => {
  const rule = await ruleWithAddress();
  await close(await w.task({ status: 'in_progress' }));
  answers = [503, 429, 'drop', 500, 502];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    assert.equal(await deliver(), 1);
    assert.equal(await deliver(), 0, 'the next try waits');
    const [job] = await w.q(`SELECT status, extract(epoch FROM run_at - now())::int AS wait FROM job_queue WHERE name = 'task-rule-web-send' AND org_id = $1`, [w.org]);
    const [row] = await sends(rule.id);
    assert.equal(row.attempts, attempt);
    if (attempt < 5) {
      assert.equal(row.status, 'waiting');
      assert.ok(Math.abs(job.wait - WEB_SEND_RETRY_MS[attempt - 1]! / 1000) < 10, `try ${attempt}: ${job.wait}`);
    } else assert.deepEqual([job.status, outcome(row)], ['completed', ['failed', 5, 502, null]]);
    await dueNow();
  }
  assert.equal(await deliver(), 0);
  assert.equal(new Set(got.map(({ body }) => JSON.parse(body).id)).size, 1);
  assert.equal(got.length, 5);
  const total = WEB_SEND_RETRY_MS.reduce((sum, wait) => sum + wait, 0) / 60_000;
  assert.ok(total >= 50 && total <= 70);
  assert.equal((await settings(rule.id)).web_failures, 1);
});

test('any other answer is final, and a redirect is not followed', async () => {
  const rule = await ruleWithAddress();
  for (const status of [302, 400, 404, 410]) {
    answers = [status];
    await close(await w.task({ status: 'in_progress' }));
    await deliver();
  }
  assert.deepEqual((await sends(rule.id)).map(outcome), [302, 400, 404, 410].map((status) => ['failed', 1, status, null]));
  assert.equal(got.length, 4);
});

test('nothing of the answer is kept or shown but its status', async () => {
  const rule = await ruleWithAddress();
  answers = [400];
  await close(await w.task({ status: 'in_progress' }));
  await deliver();
  const list = await (await as(w.P.admin))('GET', `/api/workflows/${rule.id}/sends`);
  assert.equal(list.body.sends[0].response_status, 400);
  const stored = JSON.stringify([await sends(rule.id), await w.q('SELECT * FROM workflow_runs WHERE rule_id = $1', [rule.id]), await w.q('SELECT * FROM job_queue WHERE org_id = $1', [w.org])]);
  assert.doesNotMatch(stored + list.text, /private words/);
});

test('a slow address is given up at the time limit', async () => {
  answers = ['hang'];
  const started = Date.now();
  await assert.rejects(postPublicHttps(ADDRESS, { body: '{}', headers: {}, timeoutMs: 300, userAgent: 'x' }), /timed out/);
  assert.ok(Date.now() - started < 2_000);
});

test('only a public https address is saved', async () => {
  const api = await as(w.P.admin);
  const refuse = async (web_address: string, why: string) => {
    const res = await api('POST', '/api/workflows', { name: 'No', trigger_type: 'task.created', trigger_config: {}, action_type: 'send_to_address', action_config: {}, web_address });
    assert.deepEqual([res.status, res.body.code, res.body.error], [400, 'WEB_ADDRESS_REFUSED', 'Use a public web address that starts with https://'], why);
  };
  for (const address of ['http://hooks.example.com/', 'https://user:pw@hooks.example.com/', 'https://hooks.example.com:8443/', 'https://127.0.0.1/', 'https://10.0.0.4/', 'https://169.254.169.254/latest',
    'https://[::1]/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[::ffff:10.0.0.4]/', 'https://[64:ff9b::a00:4]/', 'ftp://hooks.example.com/', 'hooks.example.com', `https://hooks.example.com/${'a'.repeat(2_100)}`]) await refuse(address, address);
  for (const list of [['10.0.0.4'], ['93.184.216.34', '127.0.0.1'], ['fd00::1'], ['::1'], []]) {
    addresses = list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    await refuse('https://inside.example.com/', `it resolves to ${list.join(', ') || 'nothing'}`);
  }
  assert.equal(asked.length, 0);
});

test('a name that changes to a private address after it was saved reaches nothing', async () => {
  const rule = await ruleWithAddress();
  for (const [address, family] of [['127.0.0.1', 4], ['::1', 6], ['fd00::7', 6], ['169.254.169.254', 4]] as const) {
    addresses = [...PUBLIC, { address, family }];
    await close(await w.task({ status: 'in_progress' }));
    await deliver();
  }
  assert.equal(asked.length + got.length, 0, 'no connection was opened');
  assert.deepEqual((await sends(rule.id)).map(outcome), Array(4).fill(['waiting', 1, null, 'no_answer']));
});

test('a message goes out only for a task that who saved the rule last may open then', async () => {
  const rule = await ruleWithAddress({}, w.P.owner);
  const hidden = await w.task({ status: 'in_progress', created_by: w.P.member, metadata: { visibility: 'restricted', visible_user_ids: [w.P.member, w.P.admin] } });
  await close(hidden);
  await deliver();
  assert.deepEqual((await sends(rule.id)).map(outcome), [['stopped', 0, null, 'task_unavailable']]);
  // The same rule, saved by somebody who may open such a task.
  assert.equal((await (await as(w.P.admin))('PATCH', `/api/workflows/${rule.id}`, { name: 'Tell them' })).status, 200);
  const other = await w.task({ status: 'in_progress', created_by: w.P.member, metadata: { visibility: 'restricted', visible_user_ids: [w.P.member, w.P.admin] } });
  await close(other);
  // Hidden from them before a later try: that try does not go out.
  answers = [500];
  await deliver();
  assert.equal(got.length, 1);
  await w.q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}' WHERE id = $1`, [other]);
  await dueNow();
  await deliver();
  assert.equal(got.length, 1);
  assert.deepEqual(outcome((await sends(rule.id))[1]), ['stopped', 1, null, 'task_unavailable']);
  const list = await (await as(w.P.owner))('GET', `/api/workflows/${rule.id}/sends`);
  assert.deepEqual(list.body.sends.map((send: any) => send.task), [null, null], 'nor is it named to an owner who may not open it');
  assert.equal((await settings(rule.id)).web_failures, 0, 'a message that was held back is no failure');
});

test('it stops when who saved the rule is no longer an owner or admin, and says so', async () => {
  const boss = randomUUID();
  await w.q(`INSERT INTO users (id, email, name, kind) VALUES ($1, $1 || '@rules.test', 'Bea Boss', 'human')`, [boss]);
  await w.q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'admin')`, [w.org, boss]);
  for (const change of [`role = 'member'`, `role = 'guest'`, 'is_active = false']) {
    await w.clearRules();
    await w.q(`UPDATE org_members SET role = 'admin', is_active = true WHERE user_id = $1`, [boss]);
    const rule = await ruleWithAddress({ action_type: 'add_comment', action_config: { template: 'The rule ran.' } }, boss);
    const [early, late] = [await w.task({ status: 'in_progress' }), await w.task({ status: 'in_progress' })];
    await close(early);
    await w.q(`UPDATE org_members SET ${change} WHERE user_id = $1`, [boss]);
    await deliver();
    assert.deepEqual((await sends(rule.id)).map(outcome), [['stopped', 0, null, 'saver']], change);
    await close(late);
    assert.equal((await sends(rule.id)).length, 1, 'nothing more is queued');
    // A rule made by somebody who is a guest now acts only on tasks they may see.
    assert.equal((await w.q(`SELECT 1 FROM task_comments WHERE task_id = $1 AND content = 'The rule ran.'`, [late])).length, change.includes('guest') ? 0 : 1, 'its other steps still run');
    const shown = (await (await as(w.P.admin))('GET', '/api/workflows')).body[0];
    assert.deepEqual([shown.web_address.stopped, shown.web_address.saved_by_name], ['saver', 'Bea Boss']);
    // Being an admin again does not start it: somebody saves the rule.
    await w.q(`UPDATE org_members SET role = 'admin', is_active = true WHERE user_id = $1`, [boss]);
    assert.equal((await (await as(w.P.admin))('GET', '/api/workflows')).body[0].web_address.stopped, 'saver');
    assert.equal((await (await as(w.P.admin))('PATCH', `/api/workflows/${rule.id}`, { web_address_resume: true })).body.web_address.stopped, null);
    assert.equal((await settings(rule.id)).saved_by, w.P.admin);
  }
  assert.equal(got.length, 0);
});

test('twenty failures in a row pause it once and tell who saved it; one that arrives starts the count again', async () => {
  const rule = await ruleWithAddress();
  await w.q('UPDATE workflow_rule_settings SET web_failures = 18 WHERE rule_id = $1', [rule.id]);
  const send = async (answer: number) => { answers = [answer]; await close(await w.task({ status: 'in_progress' })); await deliver(); };
  await send(200);
  assert.equal((await settings(rule.id)).web_failures, 0);
  await w.q('UPDATE workflow_rule_settings SET web_failures = 18 WHERE rule_id = $1', [rule.id]);
  await send(400);
  assert.equal((await settings(rule.id)).web_paused_at, null);
  const [last, after1] = [await w.task({ status: 'in_progress' }), await w.task({ status: 'in_progress' })];
  answers = [400];
  await close(last);
  await close(after1);
  await deliver();
  const paused = await settings(rule.id);
  assert.deepEqual([paused.web_pause_reason, paused.web_failures], ['failures', 20]);
  assert.deepEqual((await sends(rule.id)).slice(-2).map((row) => row.reason).sort(), ['paused', null].sort());
  const notices = await w.q(`SELECT user_id, title, body, link FROM notifications WHERE org_id = $1 AND metadata->>'workflow_id' = $2`, [w.org, rule.id]);
  assert.deepEqual(notices.map((notice) => [notice.user_id, notice.link]), [[w.P.admin, '/settings/workflows']]);
  assert.match(notices[0].title, /Tell the shop/);
  assert.doesNotMatch(notices[0].body, /abc/, 'the address itself may hold a key');
  await send(200);
  assert.equal(got.length, 3, 'paused: nothing goes out');
  assert.equal((await (await as(w.P.admin))('PATCH', `/api/workflows/${rule.id}`, { name: 'Renamed' })).body.web_address.stopped, 'failures', 'a rename does not turn it on');
  assert.equal((await (await as(w.P.admin))('PATCH', `/api/workflows/${rule.id}`, { web_address_resume: true })).body.web_address.stopped, null);
  assert.equal((await settings(rule.id)).web_failures, 0);
  await send(200);
  assert.equal(got.length, 4);
});

test('a rule turned off or without its address sends nothing that still waited', async () => {
  const rule = await ruleWithAddress({ action_type: 'add_comment', action_config: { template: 'x' } });
  await close(await w.task({ status: 'in_progress' }));
  const api = await as(w.P.admin);
  await api('PATCH', `/api/workflows/${rule.id}`, { is_active: false });
  await deliver();
  await api('PATCH', `/api/workflows/${rule.id}`, { is_active: true });
  await close(await w.task({ status: 'in_progress' }));
  assert.equal((await api('PATCH', `/api/workflows/${rule.id}`, { web_address: null })).body.sends_to_address, false);
  await deliver();
  assert.deepEqual((await sends(rule.id)).map((row) => row.reason), ['rule_off', 'address_removed']);
  assert.equal(got.length, 0);
  assert.equal((await settings(rule.id)).web_secret_encrypted, null);
});

test('the same change and the same job, delivered twice, send once', async () => {
  const rule = await ruleWithAddress();
  await close(await w.task({ status: 'in_progress' }));
  await deliver();
  await w.q(`UPDATE job_queue SET status = 'pending', run_at = now() WHERE org_id = $1`, [w.org]);
  await w.drain('workflow-execute');
  await deliver();
  assert.equal(got.length, 1);
  const [row] = await sends(rule.id);
  await deliverWebSend(w.org, row.id);
  await deliverWebSend(w.otherOrg, row.id);
  assert.equal(got.length, 1);
});

test('the secret is shown once, kept encrypted and can be renewed', async () => {
  const rule = await ruleWithAddress();
  const api = await as(w.P.admin);
  const stored = await settings(rule.id);
  assert.ok(rule.web_address_secret.length >= 40);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(rule.web_address_secret));
  const read = await api('GET', '/api/workflows');
  assert.doesNotMatch(read.text, /secret/i);
  const saved = await api('PATCH', `/api/workflows/${rule.id}`, { web_address: 'https://hooks.example.com/other' });
  assert.equal(saved.body.web_address_secret, undefined, 'another address keeps the secret');
  assert.equal((await settings(rule.id)).web_secret_encrypted, stored.web_secret_encrypted);
  const renewed = await api('POST', `/api/workflows/${rule.id}/web-address/secret`);
  assert.equal(renewed.status, 200, renewed.text);
  assert.notEqual(renewed.body.web_address_secret, rule.web_address_secret);
  await close(await w.task({ status: 'in_progress' }));
  await deliver();
  const { headers, body } = got[0]!;
  assert.equal(headers['x-deft-webhook-signature'], `sha256=${createHmac('sha256', renewed.body.web_address_secret).update(`${headers['x-deft-webhook-timestamp']}.${body}`).digest('hex')}`);
  const audit = await w.q(`SELECT action, after_state FROM audit_log WHERE entity_id = $1 ORDER BY created_at`, [rule.id]);
  assert.deepEqual(audit.map((row) => row.action), ['task_rule.created', 'task_rule.changed', 'task_rule.secret_renewed']);
  assert.doesNotMatch(JSON.stringify(audit), /key=abc|_secret":"/);
});

test('an edit from an older page keeps the address and its secret', async () => {
  const rule = await ruleWithAddress({ action_type: 'add_comment', action_config: { template: 'x' } });
  const before = await settings(rule.id);
  const api = await as(w.P.admin);
  for (const body of [{ is_active: false }, { is_active: true }, { name: 'Again', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'add_comment', action_config: { kind: 'add_comment', template: 'y' } }]) {
    const res = await api('PATCH', `/api/workflows/${rule.id}`, body);
    assert.deepEqual([res.status, res.body.web_address.url], [200, ADDRESS], res.text);
  }
  const after1 = await settings(rule.id);
  assert.deepEqual([after1.web_url, after1.web_secret_encrypted], [before.web_url, before.web_secret_encrypted]);
});

test('a rule keeps at least one action', async () => {
  const api = await as(w.P.admin);
  const bare = { name: 'Bare', trigger_type: 'task.created', trigger_config: {}, action_type: 'send_to_address', action_config: {} };
  assert.equal((await api('POST', '/api/workflows', bare)).status, 400);
  assert.equal((await api('POST', '/api/workflows', { ...bare, action_type: 'composite', action_config: { actions: [{ kind: 'send_to_address' }] }, web_address: ADDRESS })).status, 400);
  const rule = await ruleWithAddress();
  const removed = await api('PATCH', `/api/workflows/${rule.id}`, { web_address: null });
  assert.deepEqual([removed.status, removed.body.error], [400, 'a rule needs at least one action']);
  assert.equal((await settings(rule.id)).web_url, ADDRESS);
  assert.equal((await api('PATCH', `/api/workflows/${rule.id}`, { web_address: null, action_type: 'add_comment', action_config: { template: 'x' } })).status, 200);
});

test('a test sends one made-up message, once, even from a paused step', async () => {
  const rule = await ruleWithAddress();
  await w.q(`UPDATE workflow_rule_settings SET web_paused_at = now(), web_pause_reason = 'failures', web_failures = 20 WHERE rule_id = $1`, [rule.id]);
  const api = await as(w.P.admin);
  const first = await api('POST', `/api/workflows/${rule.id}/web-address/test`);
  assert.equal(first.status, 202, first.text);
  assert.equal((await api('POST', `/api/workflows/${rule.id}/web-address/test`)).body.id, first.body.id);
  answers = [500];
  await deliver();
  assert.equal(got.length, 1);
  assert.deepEqual([JSON.parse(got[0]!.body).kind, JSON.parse(got[0]!.body).task.key], ['test', 'EXAMPLE-1']);
  assert.ok(got[0]!.headers['x-deft-webhook-signature']);
  const [row] = (await api('GET', `/api/workflows/${rule.id}/sends`)).body.sends;
  assert.deepEqual([row.kind, row.status, row.response_status, row.task], ['test', 'failed', 500, null], 'a test is not tried again');
  assert.equal((await settings(rule.id)).web_failures, 20, 'nor counted');
});

test('the rule shows its last twenty sends', async () => {
  const rule = await ruleWithAddress();
  const task = await w.task();
  await w.q(`INSERT INTO workflow_web_sends (id, org_id, rule_id, task_id, event_id, kind, event_at, status, finished_at, created_at)
    SELECT gen_random_uuid()::text, $1, $2, $3, 'e' || n, 'task.created', now(), 'sent', now(), now() - (100 - n) * interval '1 minute' FROM generate_series(1, 70) n`, [w.org, rule.id, task]);
  const list = (await (await as(w.P.admin))('GET', `/api/workflows/${rule.id}/sends`)).body.sends;
  assert.equal(list.length, 20);
  assert.deepEqual([list[0].event_id, list[0].task.title], ['e70', 'Ship it']);
  await close(await w.task({ status: 'in_progress' }));
  await deliver();
  assert.equal((await sends(rule.id)).length, 50, 'older ones are cleared away');
});

test('only an owner or admin sees the address and its sends, tests it or renews its secret', async () => {
  const rule = await ruleWithAddress();
  const calls = [['GET', `/api/workflows/${rule.id}/sends`], ['GET', '/api/workflows/web-address-example'], ['POST', `/api/workflows/${rule.id}/web-address/test`],
    ['POST', `/api/workflows/${rule.id}/web-address/secret`], ['PATCH', `/api/workflows/${rule.id}`]] as const;
  const before = await settings(rule.id);
  for (const [name, who] of [['a member', w.P.member], ['a guest', w.P.guest], ['a removed admin', w.P.left], ['an agent', w.P.agent]] as const) {
    const api = await as(who);
    for (const [method, path] of calls) assert.equal((await api(method, path, method === 'PATCH' ? { web_address: null } : undefined)).status, 403, `${name}: ${method} ${path}`);
  }
  const outside = await as(w.P.outsider, w.otherOrg);
  for (const [method, path] of calls) {
    if (path.endsWith('example')) continue;
    assert.equal((await outside(method, path, method === 'PATCH' ? { web_address: ADDRESS } : undefined)).status, 404, `another workspace: ${method} ${path}`);
  }
  assert.deepEqual(await settings(rule.id), before);
  assert.equal((await sends(rule.id)).length, 0);
  const seen = await (await as(w.P.member))('GET', '/api/workflows');
  assert.equal(seen.body[0].sends_to_address, true);
  assert.doesNotMatch(seen.text, /hooks\.example\.com|web_address"|saved_by/);
  assert.equal((await (await as(w.P.owner))('GET', '/api/workflows')).body[0].web_address.url, ADDRESS);
});

test('at the workspace’s limit of outside requests a message waits, which is no try and no failure', async () => {
  const rule = await ruleWithAddress();
  await close(await w.task({ status: 'in_progress' }));
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, outgoingPerMinute: 1 }, () => undefined);
  try {
    takeOutgoingRequest();
    await deliver();
    assert.deepEqual([got.length, outcome((await sends(rule.id))[0])], [0, ['waiting', 0, null, null]]);
    await w.q(`UPDATE workflow_web_sends SET created_at = now() - interval '3 hours' WHERE rule_id = $1`, [rule.id]);
    await dueNow();
    await deliver();
    assert.deepEqual(outcome((await sends(rule.id))[0]), ['stopped', 0, null, 'limit']);
    assert.equal((await settings(rule.id)).web_failures, 0);
  } finally {
    _setWorkspaceLimitsForTest(undefined);
  }
});

test('a rule acts for who saved it last: its maker may be a guest by then', async () => {
  const boss = randomUUID();
  await w.q(`INSERT INTO users (id, email, name, kind) VALUES ($1, $1 || '@rules.test', 'Bea Boss', 'human')`, [boss]);
  await w.q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'admin')`, [w.org, boss]);
  const rule = await ruleWithAddress({ action_type: 'add_comment', action_config: { template: 'The rule ran.' } }, boss);
  const commented = async (task: string) => (await w.q(`SELECT 1 FROM task_comments WHERE task_id = $1 AND content = 'The rule ran.'`, [task])).length;
  await w.q(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [boss]);
  const [early, late] = [await w.task({ status: 'in_progress' }), await w.task({ status: 'in_progress' })];
  await close(early);
  assert.deepEqual([await commented(early), (await sends(rule.id)).length], [0, 0], 'the guest cannot see the task');
  assert.equal((await (await as(w.P.owner))('PATCH', `/api/workflows/${rule.id}`, { web_address_resume: true })).status, 200);
  await close(late);
  assert.equal(await commented(late), 1);
  assert.equal(await deliver(), 1);
  assert.deepEqual((await sends(rule.id)).map(outcome), [['sent', 1, 200, null]]);
});

test('a test goes out although who saved the rule last is no longer an owner or admin', async () => {
  const boss = randomUUID();
  await w.q(`INSERT INTO users (id, email, name, kind) VALUES ($1, $1 || '@rules.test', 'Bea Boss', 'human')`, [boss]);
  await w.q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'admin')`, [w.org, boss]);
  const rule = await ruleWithAddress({}, boss);
  await w.q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [boss]);
  assert.equal((await (await as(w.P.admin))('POST', `/api/workflows/${rule.id}/web-address/test`)).status, 202);
  await deliver();
  assert.deepEqual((await sends(rule.id)).map(outcome), [['sent', 1, 200, null]]);
  assert.equal(JSON.parse(got[0]!.body).task.key, 'EXAMPLE-1');
  await close(await w.task({ status: 'in_progress' }));
  await deliver();
  assert.equal(got.length, 1, 'a task still does not');
});

test('the last sends name no task of a deleted project', async () => {
  const rule = await ruleWithAddress();
  const gone = randomUUID();
  await w.q(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Old', 'RUO')`, [gone, w.org]);
  await close(await w.task({ status: 'in_progress', project_id: gone, title: 'Old plan' }));
  await deliver();
  const list = async () => (await (await as(w.P.admin))('GET', `/api/workflows/${rule.id}/sends`)).body.sends.map((one: any) => one.task);
  assert.deepEqual(await list(), [{ key: 'RUO-1', title: 'Old plan' }]);
  await w.q('UPDATE projects SET is_deleted = true WHERE id = $1', [gone]);
  assert.deepEqual(await list(), [null]);
});
