/**
 * Who hears a reply that mentions nobody: the agent asked last in that thread,
 * before and after it answered, or Defty where Defty itself answered. The lines
 * Deft writes about a question are nobody's turn. The same under a document
 * comment and a task comment.
 *
 *   pnpm --filter @deft/api test test/agent-follow-up-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';

let fx: DrivesFixture;
let closeDb: () => Promise<void>;
let deliver: (job: { data: unknown }) => Promise<void>;
let dana = '';
let kai = '';
/** Everyone may use it. */
let ember = '';
/** Only Dana may use it. */
let robin = '';
let defty = '';
let project = '';

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const call = async (as: string, method: string, path: string, body?: unknown) => {
  const response = await fx.request(as, method, path, body);
  const json = await response.json() as any;
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
  return json;
};
const at = (id: string) => nativeMentionToken(nativeMentionRef('person', id));

/** Writes in the room, or in the thread under `thread`, through the web route. */
const say = async (as: string, content: string, thread?: string): Promise<string> =>
  (await call(as, 'POST', `/api/messages/${fx.spaces.team}`, { content, ...(thread ? { parent_id: thread } : {}) })).id;
/** An agent's own message in a thread, as it posts one. */
const answers = async (agent: string, thread: string, content = 'Here you are.') => {
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), fx.orgId, fx.spaces.team, agent, content, thread]);
  // The database's clock may be a little ahead of this process's: nobody replies to an answer from the future.
  await q(`UPDATE messages SET created_at = created_at - interval '5 seconds' WHERE id = $1 OR parent_id = $1`, [thread]);
};
/** Who was woken by a message; each agent's delivery is carried out, so its line stands in the room. */
async function heard(messageId: string): Promise<string[]> {
  const { rows } = await q(`SELECT job.name, job.data, employee.name AS agent FROM job_queue job
    LEFT JOIN agent_employees employee ON employee.id = job.data->>'employeeId'
    WHERE job.org_id = $1 AND job.data->>'messageId' = $2 AND job.name IN ('agent-reply', 'agent-employee-message')`, [fx.orgId, messageId]);
  for (const row of rows) if (row.agent) await deliver({ data: row.data });
  return rows.map((row) => row.agent ?? 'Defty').sort();
}
/** Which agents were handed a comment, and whether as a follow-up. */
const handed = async (commentId: string) => (await q(`SELECT employee.name, event.payload->>'followed' AS followed
  FROM agent_channel_events event JOIN agent_employees employee ON employee.id = event.agent_employee_id
  WHERE event.org_id = $1 AND $2 IN (event.payload->>'comment_id', event.payload->>'reply_id')`, [fx.orgId, commentId]))
  .rows.map((row) => `${row.name}${row.followed === 'true' ? ' (follow-up)' : ''}`);

before(async () => {
  if (options.skip) return;
  const [{ messageRoutes }, { taskRoutes }, { documentCommentRoutes }, { handleAgentEmployeeMessage }, { ensureDeftyMembership }, { setOrgAPIKey }] = await Promise.all([
    import('../src/routes/messages.js'), import('../src/routes/tasks.js'), import('../src/routes/document-comments.js'),
    import('../src/workers/handlers/agent-employee-message.js'), import('../src/lib/ensure-defty-membership.js'), import('../src/lib/org-ai-config.js'),
  ]);
  ({ closeDb } = await import('../src/lib/db.js'));
  deliver = (job) => handleAgentEmployeeMessage(job as never);
  fx = await setupDrivesFixture('follow-up', { routes: [
    { path: '/api/messages', app: messageRoutes }, { path: '/api/tasks', app: taskRoutes },
    { path: '/api/documents/:id/comments', app: documentCommentRoutes },
  ] });
  ({ member: dana, member2: kai, agentUser: ember } = fx.people);
  for (const [id, name] of [[dana, 'Dana Roy'], [kai, 'Kai Lund'], [ember, 'Ember']]) await q('UPDATE users SET name = $2 WHERE id = $1', [id, name]);
  await q(`UPDATE agent_employees SET name = 'Ember', slug = 'ember' WHERE user_id = $1`, [ember]);
  const employee = randomUUID();
  robin = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
  await q(`UPDATE users SET name = 'Robin' WHERE id = $1`, [robin]);
  await q(`UPDATE agent_employees SET name = 'Robin', slug = 'robin', created_by = $2, heartbeat_overrides = $3 WHERE id = $1`,
    [employee, dana, JSON.stringify({ access_policy: { preset: 'private', allowed_user_ids: [], allowed_team_ids: [] } })]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, robin]);
  // No request is made with this key: it makes Defty able to answer, so a wrong wake shows.
  await setOrgAPIKey(fx.orgId, 'anthropic', 'sk-ant-follow-up-test-not-real');
  defty = await ensureDeftyMembership(fx.orgId);
  project = randomUUID();
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Launch', 'LCH', $3)`, [project, fx.orgId, dana]);
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (!fx) return;
  for (const table of ['agent_actions', 'agent_channel_connections', 'agent_channel_events', 'document_comment_replies', 'document_comments',
    'attention_events', 'attention_items', 'notifications', 'job_queue', 'native_reference_states', 'native_create_requests',
    'task_activity', 'task_comments', 'tasks', 'projects']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]).catch(() => undefined);
  }
  await q('DELETE FROM messages WHERE org_id = $1 AND parent_id IS NOT NULL', [fx.orgId]);
  await q('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
  await fx.teardown();
  await closeDb();
});

for (const online of [false, true]) {
  test(`every follow-up reaches the agent asked last, before and after it answers (${online ? 'its program runs' : 'its program is off'})`, options, async () => {
    if (online) {
      await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, protocol_version, last_seen_at)
        SELECT $1, org_id, id, runtime_kind, 'connected', 'test', now() FROM agent_employees WHERE user_id = $2`, [randomUUID(), ember]);
    }
    for (const askedIn of ['the room', 'a thread']) {
      const root = await say(dana, askedIn === 'the room' ? `${at(ember)} three names for the shop?` : 'Names for the shop');
      if (askedIn === 'the room') assert.deepEqual(await heard(root), ['Ember']);
      else assert.deepEqual(await heard(await say(dana, `${at(ember)} three ideas?`, root)), ['Ember']);

      assert.deepEqual(await heard(await say(dana, 'Short ones please', root)), ['Ember'], `asked in ${askedIn}, before the answer`);
      await answers(ember, root);
      for (let turn = 1; turn <= 5; turn += 1) {
        assert.deepEqual(await heard(await say(dana, `And another, number ${turn}`, root)), ['Ember'], `asked in ${askedIn}, follow-up ${turn}`);
        if (turn !== 2) await answers(ember, root);
      }
    }
  });
}

test('a follow-up from a person’s own app reaches the agent too, and not Defty', options, async () => {
  const { humanSendMessage, humanMessagePost } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: fx.orgId, user_id: dana, role: 'member', principal_kind: 'human', scopes: ['read:workspace', 'read:messages', 'write:messages'] } as any;
  const root = await say(dana, `${at(ember)} what is left?`);
  await heard(root);
  for (const result of [
    await humanSendMessage({ thread_id: root, content: 'And next week?' } as any, ctx),
    await humanMessagePost({ space_id: fx.spaces.team, parent_id: root, content: 'And after that?' } as any, ctx),
  ]) {
    assert.ok(!result.isError, JSON.stringify(result));
    assert.deepEqual(await heard(JSON.parse((result.content[0] as { text: string }).text).id), ['Ember']);
  }
});

test('Defty follows only where Defty itself answered', options, async () => {
  const own = await say(dana, 'What is on today?');
  await answers(defty, own, 'Two meetings.');
  assert.deepEqual(await heard(await say(dana, 'And tomorrow?', own)), ['Defty']);

  const root = await say(dana, `${at(ember)} what is left?`);
  await heard(root);
  await answers(ember, root);
  await answers(defty, root, 'I moved the meeting.');
  assert.deepEqual(await heard(await say(dana, 'Thanks. To when?', root)), ['Defty'], 'both took part: the agent is not pulled in');
  assert.deepEqual(await heard(await say(dana, `${at(ember)} and you?`, root)), ['Ember']);
  assert.deepEqual(await heard(await say(dana, 'Any news?', root)), ['Ember'], 'the newest question wins before the answer');
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, 'What else?', root)), ['Ember']);
  await answers(defty, root);
  assert.deepEqual(await heard(await say(dana, 'What time?', root)), ['Defty'], 'a later answer beats an earlier mention');
});

test('a leading name can switch agents in either direction and only one answers', options, async () => {
  for (const [first, second, name] of [[ember, robin, 'Ember'], [ember, defty, 'Ember'], [defty, ember, 'Defty']] as const) {
    const root = await say(dana, 'Review');
    await answers(first, root);
    await answers(second, root);
    assert.deepEqual(await heard(await say(dana, `${name}, can you verify that, please?`, root)), [name]);
    assert.deepEqual(await heard(await say(dana, 'And tomorrow?', root)), [name]);
  }
});

test('asking Defty most recently also works before the answer and a later agent answer takes over', options, async () => {
  const root = await say(dana, 'Planning');
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, '@defty check my calendar', root)), ['Defty']);
  await q(`UPDATE messages SET created_at = created_at - interval '5 seconds' WHERE id = $1 OR parent_id = $1`, [root]);
  assert.deepEqual(await heard(await say(dana, 'For Friday', root)), ['Defty']);
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, 'Any more?', root)), ['Ember']);
});

test('someone who may not use the agent does not reach it by replying, and Defty does not step in', options, async () => {
  const root = await say(dana, `${at(robin)} what is left?`);
  assert.deepEqual(await heard(root), ['Robin']);
  assert.deepEqual(await heard(await say(kai, 'What about the budget?', root)), []);
  await answers(robin, root);
  assert.deepEqual(await heard(await say(kai, 'And the budget?', root)), []);
  assert.deepEqual(await heard(await say(dana, 'Robin, and the budget?', root)), ['Robin']);

  const refused = await say(kai, `${at(robin)} hello?`);
  assert.deepEqual(await heard(refused), []);
  assert.deepEqual(await heard(await say(dana, 'I can ask it.', refused)), [], 'it never heard the first question');
});

test('only visible participants other than the writer can be addressed by name', options, async () => {
  const root = await say(dana, 'Agenda');
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, 'Kai, check this', root)), ['Ember'], 'room member outside the thread');
  assert.deepEqual(await heard(await say(dana, 'Dana, how about tomorrow?', root)), ['Ember'], 'writer');
  await say(kai, 'Here I am', root);
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, 'Kai, can you check?', root)), []);
  assert.deepEqual(await heard(await say(dana, 'And tomorrow?', root)), []);
  assert.deepEqual(await heard(await say(dana, 'Ember, and tomorrow?', root)), ['Ember']);
  assert.deepEqual(await heard(await say(dana, 'Why?', root)), ['Ember']);
  await q("UPDATE users SET name = 'Ember James' WHERE id = $1", [kai]);
  try {
    assert.deepEqual(await heard(await say(dana, 'Ember, how about Friday?', root)), ['Ember']);
  } finally {
    await q("UPDATE users SET name = 'Kai Lund' WHERE id = $1", [kai]);
  }
});

test('the old user name of a renamed agent cannot redirect a reply', options, async () => {
  const root = await say(dana, 'Schedule');
  await answers(ember, root);
  await q("UPDATE users SET name = 'Ash' WHERE id = $1", [ember]);
  try {
    assert.deepEqual(await heard(await say(dana, 'Ash, check Q2', root)), ['Ember']);
  } finally {
    await q("UPDATE users SET name = 'Ember' WHERE id = $1", [ember]);
  }
});

test('a member can address a paused workspace agent by handle, but not a private one', options, async () => {
  const { normalizeChatMentions } = await import('../src/lib/defty-wake.js');
  await q('UPDATE agent_employees SET is_active = false WHERE user_id IN ($1, $2)', [ember, robin]);
  try {
    assert.deepEqual(await heard(await say(kai, '@ember review this')), ['Ember'], 'the delivery worker receives the question');
    assert.equal(await normalizeChatMentions(fx.orgId, '@robin review this', kai), '@robin review this');
    assert.equal(await normalizeChatMentions(fx.orgId, '@robin review this', dana), `<@${robin}|Robin> review this`);
  } finally {
    await q('UPDATE agent_employees SET is_active = true WHERE user_id IN ($1, $2)', [ember, robin]);
  }
});

test('a guest’s typed handle reveals neither an unseen agent nor a competing human', options, async () => {
  const hidden = await fx.addPerson({ kind: 'agent', agentEmployeeId: randomUUID() });
  await q("UPDATE agent_employees SET name = 'Hidden Assistant', slug = 'unseen' WHERE user_id = $1", [hidden]);
  const content = 'Hey @unseen what is this?';
  const posted = await call(fx.people.guest, 'POST', `/api/messages/${fx.spaces.team}`, { content });
  assert.equal(posted.content, content);
  assert.equal(JSON.stringify(posted).includes(hidden), false);
  assert.equal(JSON.stringify(posted).includes('Hidden Assistant'), false);
  assert.deepEqual(await heard(posted.id), []);
  const root = await say(dana, `${at(hidden)} schedule`);
  await answers(ember, root);
  assert.deepEqual(await heard(await say(fx.people.guest, 'Hidden, can you check?', root)), ['Ember']);
  const { normalizeChatMentions } = await import('../src/lib/defty-wake.js');
  await q("UPDATE users SET name = 'Ember' WHERE id = $1", [fx.people.owner]);
  assert.equal(await normalizeChatMentions(fx.orgId, '@ember help', fx.people.guest), `<@${ember}|Ember> help`);
  assert.equal(await normalizeChatMentions(fx.orgId, '@ember help', dana), '@ember help');
});

test('a guest’s follow-up ignores even a mentioned participant whose name they cannot see', options, async () => {
  await q("UPDATE users SET name = 'Luna Smith' WHERE id = $1", [fx.people.owner]);
  const root = await say(dana, `${at(fx.people.owner)} agenda`);
  await answers(ember, root);
  assert.deepEqual(await heard(await say(fx.people.guest, 'Luna, can you check?', root)), ['Ember']);
  assert.deepEqual(await heard(await say(dana, 'Luna, can you check?', root)), []);
});

test('Defty stays out of a conversation between people until named again', options, async () => {
  const root = await say(kai, 'Agenda');
  await answers(defty, root);
  assert.deepEqual(await heard(await say(dana, 'Kai, which day?', root)), []);
  assert.deepEqual(await heard(await say(dana, 'And tomorrow?', root)), []);
  assert.deepEqual(await heard(await say(dana, 'Defty, and tomorrow?', root)), ['Defty']);
  assert.deepEqual(await heard(await say(dana, 'Why?', root)), ['Defty']);
});

test('an old answer stays open for one person, but a group needs to name the agent', options, async () => {
  for (const [agent, name] of [[ember, 'Ember'], [defty, 'Defty']] as const) {
    for (const group of [false, true]) {
      const root = await say(dana, 'Schedule');
      if (group) await say(kai, 'For Monday', root);
      await answers(agent, root);
      await q("UPDATE messages SET created_at = created_at - interval '1 week' WHERE id = $1 OR parent_id = $1", [root]);
      assert.deepEqual(await heard(await say(dana, 'When?', root)), group ? [] : [name]);
      assert.deepEqual(await heard(await say(dana, `${name}, any news?`, root)), [name]);
    }
  }
});

test('replying directly to an agent resumes its turn without changing the thread root', options, async () => {
  for (const [agent, name] of [[ember, 'Ember'], [defty, 'Defty']] as const) {
    const root = await say(kai, 'Schedule');
    await answers(agent, root);
    const answer = (await q('SELECT id FROM messages WHERE parent_id = $1 AND user_id = $2', [root, agent])).rows[0].id;
    assert.deepEqual(await heard(await say(dana, 'Thanks!', root)), []);
    const mine = await say(dana, 'And also check Q3?', root);
    assert.deepEqual(await heard(mine), [name]);
    assert.deepEqual(await heard(await say(dana, 'And also Q4?', mine)), [name]);
    assert.deepEqual(await heard(await say(dana, 'Kai, can you take this?', answer)), []);
    assert.deepEqual(await heard(await say(kai, 'Yes', root)), []);
    const direct = await say(dana, 'When?', answer);
    assert.deepEqual(await heard(direct), [name]);
    assert.equal((await q('SELECT parent_id FROM messages WHERE id = $1', [direct])).rows[0].parent_id, root);
    assert.deepEqual(await heard(await say(dana, 'And tomorrow?', root)), [name]);
  }
});

test('an answer that failed is a notice and cannot take the next turn', options, async () => {
  const root = await say(dana, 'Agenda');
  await answers(ember, root);
  await answers(defty, root, 'I could not finish this reply.');
  await q(`UPDATE messages SET metadata = '{"kind":"defty_reply_failed"}' WHERE parent_id = $1 AND user_id = $2`, [root, defty]);
  assert.deepEqual(await heard(await say(dana, 'Any luck?', root)), ['Ember']);
});

test('only the last 50 turns of a thread of 300 replies count, excluding notices', options, async () => {
  for (const agent of [ember, defty]) {
    const root = await say(dana, 'Schedule');
    await answers(agent, root);
    await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at)
      SELECT gen_random_uuid()::text, $1, $2, $3, 'Detail ' || n, $4, now() - interval '2 seconds' + n * interval '1 millisecond'
      FROM generate_series(2, 300) n`, [fx.orgId, fx.spaces.team, dana, root]);
    assert.deepEqual(await heard(await say(dana, 'Anything else?', root)), [], 'the first answer is out of view');
    await answers(agent, root);
    await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, metadata)
      SELECT gen_random_uuid()::text, $1, $2, $3, 'Working', $4, '{"kind":"system_note"}' FROM generate_series(1, 50)`,
    [fx.orgId, fx.spaces.team, defty, root]);
    assert.deepEqual(await heard(await say(dana, 'And tomorrow?', root)), [agent === ember ? 'Ember' : 'Defty']);
  }
});

test('people talking to each other in the thread wake nobody, until the agent is asked again', options, async () => {
  const root = await say(dana, `${at(ember)} what is left?`);
  await heard(root);
  await answers(ember, root);
  assert.deepEqual(await heard(await say(dana, `${at(kai)} can you book the room?`, root)), []);
  assert.deepEqual(await heard(await say(kai, 'Sure, done.', root)), []);
  assert.deepEqual(await heard(await say(dana, 'Thanks!', root)), []);
  assert.deepEqual(await heard(await say(dana, `${at(ember)} anything else?`, root)), ['Ember']);
  assert.deepEqual(await heard(await say(dana, 'By Friday I mean', root)), ['Ember']);
});

async function documentThread() {
  // An agent opens only what is shared with it.
  for (const agent of [ember, robin]) await fx.addDriveMember(fx.workspaceDriveId, { user: agent }, 'comment');
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Plan', json: {
    type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'follow-a' }, content: [{ type: 'text', text: 'One.' }] }],
  } });
  const body = (text: string, mention?: string) => ({ body_json: { type: 'doc', content: [{ type: 'paragraph', content: [
    ...(mention ? [{ type: 'nativeMention', attrs: { kind: 'person', id: mention } }] : []), { type: 'text', text },
  ] }] } });
  const comments = `/api/documents/${document}/comments`;
  const reply = async (as: string, thread: string, text: string, mention?: string): Promise<string> =>
    (await call(as, 'POST', `${comments}/${thread}/replies`, body(text, mention))).id;

  const thread = (await call(dana, 'POST', comments, { block_id: 'follow-a', ...body(' is this right?', ember) })).id;
  return { thread, reply, comments, body };
}

test('under a document comment, a reply reaches the agent that answered there', options, async () => {
  const { thread, reply, comments, body } = await documentThread();
  assert.deepEqual(await handed(thread), ['Ember']);
  assert.deepEqual(await handed(await reply(dana, thread, 'The first line, I mean.')), ['Ember (follow-up)'], 'before it answered');
  assert.deepEqual(await handed(await reply(ember, thread, 'Yes.')), []);
  assert.deepEqual(await handed(await reply(dana, thread, 'And the second?')), ['Ember (follow-up)']);
  assert.deepEqual(await handed(await reply(dana, thread, 'Kai, can you check it too?')), ['Ember (follow-up)']);
  const people = (await call(dana, 'POST', comments, { block_id: 'follow-a', ...body('Too long?') })).id;
  assert.deepEqual(await handed(await reply(kai, people, 'I think so.')), []);

  const mine = (await call(dana, 'POST', comments, { block_id: 'follow-a', ...body(' and this?', robin) })).id;
  await reply(robin, mine, 'Fine.');
  assert.deepEqual(await handed(await reply(kai, mine, 'Why?')), [], 'Kai may not use Robin');
});

test('an agent’s document reply cannot start another agent’s turn', options, async () => {
  const { thread, reply } = await documentThread();
  assert.deepEqual(await handed(await reply(robin, thread, ' please check', ember)), []);
  assert.deepEqual(await handed(await reply(dana, thread, ' please check', ember)), ['Ember']);
});

test('a picked person redirects a document conversation with native mentions disabled', options, async () => {
  const { thread, reply } = await documentThread();
  await reply(ember, thread, 'Yes.');
  delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    await reply(dana, thread, ' can you check?', kai);
    assert.deepEqual(await handed(await reply(kai, thread, 'Will do.')), []);
  } finally {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  }
});

test('document follow-up reads only the last 50 replies of 300', options, async () => {
  const { thread, reply } = await documentThread();
  await q(`INSERT INTO document_comment_replies (id, org_id, comment_id, body_json, body_text, author_user_id, created_at)
    SELECT gen_random_uuid()::text, $1, $2, '{}', 'Detail ' || n, $3, now() + n * interval '1 millisecond'
    FROM generate_series(1, 300) n`, [fx.orgId, thread, dana]);
  await q(`UPDATE document_comment_replies SET created_at = created_at - interval '5 seconds' WHERE comment_id = $1`, [thread]);
  assert.deepEqual(await handed(await reply(dana, thread, 'One more thing.')), [], 'the root mention is out of view');
  await reply(ember, thread, 'Here it is.');
  assert.deepEqual(await handed(await reply(dana, thread, 'And tomorrow?')), ['Ember (follow-up)']);
});

test('under a task comment, a reply reaches the agent that answered it, once', options, async () => {
  const newTask = async (assignee?: string): Promise<string> =>
    (await call(dana, 'POST', '/api/tasks', { title: 'Book the room', project_id: project, ...(assignee ? { assignee_id: assignee } : {}) })).id;
  const comment = async (as: string, task: string, content: string): Promise<string> =>
    (await call(as, 'POST', `/api/tasks/${task}/comments`, { content })).id;
  const agentComment = (agent: string, task: string) => q('INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), fx.orgId, task, agent, 'Booked.']);

  const task = await newTask();
  assert.deepEqual(await handed(await comment(dana, task, 'Who takes this?')), []);
  assert.deepEqual(await handed(await comment(dana, task, `${at(ember)} can you?`)), ['Ember']);
  assert.deepEqual(await handed(await comment(dana, task, 'For Friday.')), ['Ember (follow-up)'], 'before it answered');
  await agentComment(ember, task);
  assert.deepEqual(await handed(await comment(dana, task, 'And for Monday?')), ['Ember (follow-up)']);
  assert.deepEqual(await handed(await comment(kai, task, 'Monday is a holiday.')), [], 'Kai answers Dana, who wrote last');
  assert.deepEqual(await handed(await comment(dana, task, 'Right, thanks.')), [], 'and Dana answers Kai');

  assert.deepEqual(await handed(await comment(robin, task, `${at(ember)} please check`)), [], 'an agent cannot wake a mentioned agent');
  const assigned = await newTask(ember);
  assert.deepEqual(await handed(await comment(robin, assigned, 'Please check')), [], 'an agent cannot wake the assignee');
  await agentComment(robin, assigned);
  assert.deepEqual((await handed(await comment(dana, assigned, 'And Monday?'))).sort(), ['Ember', 'Robin (follow-up)']);
  await agentComment(ember, assigned);
  assert.deepEqual(await handed(await comment(dana, assigned, 'And for Monday?')), ['Ember'], 'whose task it is hears every comment, once');
});

test('a task comment sent again reaches the same agent, once, whoever wrote since', options, async () => {
  const task = (await call(dana, 'POST', '/api/tasks', { title: 'Book the hall', project_id: project })).id;
  await call(dana, 'POST', `/api/tasks/${task}/comments`, { content: `${at(ember)} can you?` });
  const send = async (): Promise<string> =>
    (await (await fx.request(dana, 'POST', `/api/tasks/${task}/comments`, { content: 'For Friday.' }, { 'Idempotency-Key': 'for-friday' })).json() as { id: string }).id;
  const id = await send();
  assert.deepEqual(await handed(id), ['Ember (follow-up)']);
  await call(dana, 'POST', `/api/tasks/${task}/comments`, { content: `${at(robin)} or you?` });
  assert.equal(await send(), id);
  assert.deepEqual(await handed(id), ['Ember (follow-up)']);
  // As it is when the server stops before the agent is told.
  await q("DELETE FROM agent_channel_events WHERE org_id = $1 AND payload->>'comment_id' = $2", [fx.orgId, id]);
  assert.equal(await send(), id);
  assert.deepEqual(await handed(id), ['Ember (follow-up)']);
});

test('a typed task mention keeps its original recipient before the answer', options, async () => {
  const task = (await call(dana, 'POST', '/api/tasks', { title: 'Can you help?', project_id: project })).id;
  const comment = async (content: string) => handed((await call(dana, 'POST', `/api/tasks/${task}/comments`, { content })).id);
  assert.deepEqual(await comment('@robin any news?'), ['Robin']);
  assert.deepEqual(await comment('Please upgrade @types/node'), ['Robin (follow-up)']);
  assert.deepEqual(await comment('Did the build pass?'), ['Robin (follow-up)']);
  await q("UPDATE agent_employees SET name = 'Finch', slug = 'finch' WHERE user_id = $1", [robin]);
  try {
    assert.deepEqual(await comment('For Friday.'), ['Finch (follow-up)']);
  } finally {
    await q("UPDATE agent_employees SET name = 'Robin', slug = 'robin' WHERE user_id = $1", [robin]);
  }
  assert.deepEqual(await comment('@design please review'), []);
  assert.deepEqual(await comment('One more thing.'), []);
});

test('a shared handle goes to my agent, or the only one I can ask, in chat, my own app and task comments', options, async () => {
  const { humanSendMessage, humanMessagePost } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: fx.orgId, user_id: dana, role: 'member', principal_kind: 'human', scopes: ['read:workspace', 'read:messages', 'write:messages'] } as any;
  const task = (await call(dana, 'POST', '/api/tasks', { title: 'Who answers?', project_id: project })).id;
  const comment = async (as: string) => handed((await call(as, 'POST', `/api/tasks/${task}/comments`, { content: '@claude help' })).id);
  await q(`UPDATE agent_employees SET heartbeat_overrides = coalesce(heartbeat_overrides, '{}'::jsonb)
    || '{"handle_aliases":["claude"]}'::jsonb WHERE user_id IN ($1, $2)`, [ember, robin]);
  // The notification lookup can also find this agent by its user name.
  await q("UPDATE users SET name = 'Claude' WHERE id = $1", [ember]);
  try {
    assert.deepEqual(await heard(await say(dana, '@CLAUDE help')), ['Robin']);
    assert.deepEqual(await heard(await say(kai, '@claude help')), ['Ember']);
    assert.deepEqual(await comment(dana), ['Robin']);
    assert.deepEqual(await comment(kai), ['Ember']);
    for (const post of [humanSendMessage, humanMessagePost]) {
      const result = await post({ space_id: fx.spaces.team, content: '@claude help' }, ctx);
      assert.equal(Boolean(result.isError), false);
      assert.deepEqual(await heard(JSON.parse((result.content[0] as { text: string }).text).id), ['Robin']);
    }
    await q('UPDATE agent_employees SET is_active = false WHERE user_id = $1', [robin]);
    assert.deepEqual(await heard(await say(dana, '@claude help')), ['Robin'], 'no substitute while mine is paused');
    assert.deepEqual(await comment(dana), []);
    await q('UPDATE agent_employees SET is_active = true WHERE user_id = $1', [robin]);
    await q("UPDATE users SET name = 'Claude' WHERE id = $1", [kai]);
    assert.deepEqual(await heard(await say(dana, '@claude help')), [], 'a person keeps the handle ambiguous');
    assert.deepEqual(await comment(dana), []);
  } finally {
    await q("UPDATE users SET name = 'Ember' WHERE id = $1", [ember]);
    await q("UPDATE users SET name = 'Kai Lund' WHERE id = $1", [kai]);
    await q("UPDATE agent_employees SET is_active = true, heartbeat_overrides = heartbeat_overrides - 'handle_aliases' WHERE user_id IN ($1, $2)", [ember, robin]);
  }
});
