/**
 * Thread and context readers omit internal hidden work-step rows without
 * disturbing thread follow-up, and message excerpts are cut from readable
 * plain words on whole characters with reader-scoped mentions.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const capturedPrompts: string[] = [];
const actualLlm = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, {
  namedExports: {
    ...actualLlm,
    llm: async (opts: { messages?: Array<{ content?: string }> }) => {
      capturedPrompts.push(opts.messages?.map((m) => String(m.content ?? '')).join('\n') ?? '');
      return { text: '[]', model: 'test', usage: { inputTokens: 0, outputTokens: 0 } };
    },
  },
});

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const RAW_MARKUP = /<\/?(?:p|strong|em|span)\b|&amp;|\[\[deft:/;

const orgId = randomUUID();
const owner = randomUUID();
const memberB = randomUUID();
const hiddenColleague = randomUUID();
const guest = randomUUID();
const shadow = randomUUID();
const employeeId = randomUUID();
const teamId = randomUUID();
const publicSpace = randomUUID();
const privateSpace = randomUUID();
const driveId = randomUUID();
const docId = randomUUID();
const tagId = randomUUID();
const tagMessageId = randomUUID();
const threadRoot = randomUUID();
const visibleReply = randomUUID();
const hiddenReply = randomUUID();
const hiddenRoot = randomUUID();
const deftyRoot = randomUUID();
const deftyReply = randomUUID();
const deftyHiddenStep = randomUUID();
const deftyFollowUp = randomUUID();
const empRoot = randomUUID();
const empReply = randomUUID();
const empHiddenStep = randomUUID();
const empFollowUp = randomUUID();
const longChatMsg = randomUUID();

let deftyUserId = '';
let createdDefty = false;
let client: pg.Client | undefined;
let seeded = false;

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);

  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Agents read words', `arw-${orgId}`]);
  const existingDefty = await q('SELECT id FROM users WHERE email = $1 LIMIT 1', [DEFTY_EMAIL]);
  if (existingDefty.rows[0]?.id) {
    deftyUserId = existingDefty.rows[0].id;
  } else {
    deftyUserId = randomUUID();
    createdDefty = true;
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Defty','agent',true)", [deftyUserId, DEFTY_EMAIL]);
  }
  await q(
    `INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES
     ($1,$2,'Ana Owner','human',false,NULL),
     ($3,$4,'Ben Approver','human',false,NULL),
     ($5,$6,'SecretColleague','human',false,NULL),
     ($7,$8,'Guest Reader','human',false,NULL),
     ($9,$10,'Helper Bot','agent',true,$11)`,
    [
      owner, `${owner}@example.test`,
      memberB, `${memberB}@example.test`,
      hiddenColleague, `${hiddenColleague}@example.test`,
      guest, `${guest}@example.test`,
      shadow, `${shadow}@example.test`, employeeId,
    ],
  );
  await q(
    `INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES
     ($1,$2,$3,'owner',true),
     ($4,$2,$5,'member',true),
     ($6,$2,$7,'member',true),
     ($8,$2,$9,'guest',true),
     ($10,$2,$11,'member',true),
     ($12,$2,$13,'member',true)`,
    [
      randomUUID(), orgId, owner,
      randomUUID(), memberB,
      randomUUID(), hiddenColleague,
      randomUUID(), guest,
      randomUUID(), shadow,
      randomUUID(), deftyUserId,
    ],
  );
  await q(
    `INSERT INTO spaces(id,org_id,name,type,created_by) VALUES
     ($1,$2,'arw-public','public',$3),
     ($4,$2,'arw-private','private',$3)`,
    [publicSpace, orgId, owner, privateSpace],
  );
  for (const uid of [owner, memberB, guest, shadow, deftyUserId]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), publicSpace, uid]);
  }
  for (const uid of [owner, hiddenColleague]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), privateSpace, uid]);
  }
  await q(
    `INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,is_active,heartbeat_enabled,space_ids,created_by)
     VALUES($1,$2,$3,'Helper Bot',$4,'custom','Test.','conservative',true,true,false,$5::text[],$6)`,
    [employeeId, orgId, shadow, `arw-bot-${employeeId.slice(0, 8)}`, [publicSpace], owner],
  );
  await q(
    `INSERT INTO teams(id,org_id,name,handle,default_space_id,created_by)
     VALUES($1,$2,'Core Team',$3,$4,$5)`,
    [teamId, orgId, `arw-team-${teamId.slice(0, 8)}`, publicSpace, owner],
  );
  await q(
    `INSERT INTO team_resources(id,org_id,team_id,resource_type,resource_id,created_by)
     VALUES($1,$2,$3,'space',$4,$5)`,
    [randomUUID(), orgId, teamId, publicSpace, owner],
  );

  // Thread with visible reply + hidden work-step reply, plus a hidden root row.
  await q(
    `INSERT INTO messages(id,org_id,space_id,user_id,parent_id,content,metadata,created_at) VALUES
     ($1,$2,$3,$4,NULL,'Root thread message','{}'::jsonb,NOW() - INTERVAL '10 minutes'),
     ($5,$2,$3,$4,$1,'Visible reply','{}'::jsonb,NOW() - INTERVAL '9 minutes'),
     ($6,$2,$3,$7,$1,'HIDDEN_STEP_SECRET','{"kind":"tool_result","hidden":true}'::jsonb,NOW() - INTERVAL '8 minutes'),
     ($8,$2,$3,$7,NULL,'HIDDEN_ROOT_SECRET','{"kind":"tool_result","hidden":true}'::jsonb,NOW() - INTERVAL '7 minutes')`,
    [threadRoot, orgId, publicSpace, owner, visibleReply, hiddenReply, memberB, hiddenRoot],
  );

  // Long rich HTML message with visible & hidden colleague mentions and emojis straddling 120 / 300 / 360 / 400 cutoffs.
  const richContent =
    `<p>Review <strong>Q&amp;A</strong> with [[deft:person:${owner}]] and [[deft:person:${hiddenColleague}]] `
    + `${'a'.repeat(55)}${'🚀'.repeat(40)}${'b'.repeat(160)}${'🚀'.repeat(50)}${'c'.repeat(80)}</p>`;
  await q(
    `INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at)
     VALUES($1,$2,$3,$4,$5,'{}'::jsonb,NOW() - INTERVAL '1 minute')`,
    [longChatMsg, orgId, publicSpace, owner, richContent],
  );

  // Tagged message with HTML + mention + emoji right across the 120-char boundary.
  const taggedHtml =
    `<p>Check <strong>R&amp;D</strong> with [[deft:person:${owner}]] and [[deft:person:${hiddenColleague}]] `
    + `${'x'.repeat(70)}${'🚀'.repeat(30)}</p>`;
  await q(
    `INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at)
     VALUES($1,$2,$3,$4,$5,'{}'::jsonb,NOW() - INTERVAL '2 minutes')`,
    [tagMessageId, orgId, publicSpace, owner, taggedHtml],
  );
  await q(`INSERT INTO tags(id,org_id,name) VALUES($1,$2,'arw-tag')`, [tagId, orgId]);
  await q(
    `INSERT INTO entity_tags(id,org_id,tag_id,entity_type,entity_id)
     VALUES($1,$2,$3,'message',$4)`,
    [randomUUID(), orgId, tagId, tagMessageId],
  );

  // Defty thread-follow fixture: Ana asks Defty -> Defty replies -> Ben approves (hidden row) -> Ana follows up.
  await q(
    `INSERT INTO messages(id,org_id,space_id,user_id,parent_id,content,metadata,created_at) VALUES
     ($1,$2,$3,$4,NULL,$5,'{}'::jsonb,NOW() - INTERVAL '6 minutes'),
     ($6,$2,$3,$7,$1,'Sure, I can draft that.','{}'::jsonb,NOW() - INTERVAL '5 minutes'),
     ($8,$2,$3,$9,$1,'','{"kind":"tool_result","hidden":true}'::jsonb,NOW() - INTERVAL '4 minutes'),
     ($10,$2,$3,$4,$1,'Make it shorter please','{}'::jsonb,NOW() - INTERVAL '3 minutes')`,
    [deftyRoot, orgId, publicSpace, owner, `<@${deftyUserId}|Defty> draft a status note`, deftyReply, deftyUserId, deftyHiddenStep, memberB, deftyFollowUp],
  );

  // Employee thread-follow fixture: Ana asks Helper Bot -> Helper Bot replies -> Ben approves (hidden row) -> Ana follows up.
  await q(
    `INSERT INTO messages(id,org_id,space_id,user_id,parent_id,content,metadata,created_at) VALUES
     ($1,$2,$3,$4,NULL,$5,'{}'::jsonb,NOW() - INTERVAL '6 minutes'),
     ($6,$2,$3,$7,$1,'On it, drafting now.','{}'::jsonb,NOW() - INTERVAL '5 minutes'),
     ($8,$2,$3,$9,$1,'','{"kind":"tool_result","hidden":true}'::jsonb,NOW() - INTERVAL '4 minutes'),
     ($10,$2,$3,$4,$1,'Add the timeline too','{}'::jsonb,NOW() - INTERVAL '3 minutes')`,
    [empRoot, orgId, publicSpace, owner, `<@${shadow}|Helper Bot> prepare the brief`, empReply, shadow, empHiddenStep, memberB, empFollowUp],
  );

  // Document for GET /api/search privateNotes summary cut on whole characters.
  await q(
    `INSERT INTO drives(id,org_id,name,kind,default_role,created_by)
     VALUES($1,$2,'ARW Drive','open','edit',$3)`,
    [driveId, orgId, owner],
  );
  const searchToken = `arwsearch${orgId.slice(0, 8)}`;
  // A document's text is stored as plain text: what looks like markup in it was typed.
  const docText = `${searchToken} Notes & <b>typed</b> &amp; text\n\n${'d'.repeat(60)}${'🚀'.repeat(30)}`;
  await q(
    `INSERT INTO documents(id,org_id,drive_id,title,content_json,content_text,created_by,last_edited_by)
     VALUES($1,$2,$3,$4,'{"type":"doc","content":[]}'::jsonb,$5,$6,$6)`,
    [docId, orgId, driveId, `Doc ${searchToken}`, docText, owner],
  );

  seeded = true;
});

after(async () => {
  if (seeded && client) {
    const q = (text: string, values: unknown[] = []) => client!.query(text, values).catch(() => undefined);
    await q('DELETE FROM entity_tags WHERE org_id = $1', [orgId]);
    await q('DELETE FROM tags WHERE org_id = $1', [orgId]);
    await q('DELETE FROM documents WHERE org_id = $1', [orgId]);
    await q('DELETE FROM drives WHERE org_id = $1', [orgId]);
    await q('DELETE FROM team_resources WHERE org_id = $1', [orgId]);
    await q('DELETE FROM teams WHERE org_id = $1', [orgId]);
    await q('DELETE FROM agent_employees WHERE org_id = $1', [orgId]);
    await q('DELETE FROM messages WHERE org_id = $1', [orgId]);
    await q('DELETE FROM space_members WHERE space_id = ANY($1)', [[publicSpace, privateSpace]]);
    await q('DELETE FROM spaces WHERE org_id = $1', [orgId]);
    await q('DELETE FROM org_members WHERE org_id = $1', [orgId]);
    await q('DELETE FROM users WHERE id = ANY($1)', [[owner, memberB, hiddenColleague, guest, shadow, ...(createdDefty ? [deftyUserId] : [])]]);
    await q('DELETE FROM orgs WHERE id = $1', [orgId]);
    await client.end();
  }
  await closeDb();
});

test('hidden work-step rows are omitted from thread, heartbeat, team-context, and follow-up reads', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { humanThreadFetch } = await import('../src/lib/mcp-tools/human/domains/chat.js');
  const { threadFetch } = await import('../src/lib/mcp-tools/messages.js');
  const { buildHeartbeatPrompt } = await import('../src/lib/heartbeat-prompt.js');
  const { getTeamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const { shouldFollowThread } = await import('../src/lib/defty-thread-follow.js');
  const { resolveEmployeeThreadFollowTarget } = await import('../src/lib/employee-thread-follow.js');

  // 1. Human MCP thread_fetch omits hidden reply and refuses hidden parent.
  const humanCtx = { org_id: orgId, user_id: owner, role: 'owner', scopes: ['read:messages'] } as any;
  const humanThread = await humanThreadFetch({ parent_message_id: threadRoot }, humanCtx);
  assert.ok(!humanThread.isError, humanThread.content[0]?.text);
  const humanParsed = JSON.parse(humanThread.content[0]!.text);
  assert.deepEqual(humanParsed.replies.map((r: { id: string }) => r.id), [visibleReply]);
  const humanHiddenParent = await humanThreadFetch({ parent_message_id: hiddenRoot }, humanCtx);
  assert.equal(humanHiddenParent.isError, true);

  // 2. Employee MCP thread_fetch omits hidden reply and refuses hidden parent.
  const empCtx = { org_id: orgId, employee_id: employeeId } as any;
  const empThread = await threadFetch({ caller_employee_slug: 'bot', parent_message_id: threadRoot }, empCtx);
  assert.ok(!empThread.isError, empThread.content[0]?.text);
  const empRows = JSON.parse(empThread.content[0]!.text) as Array<{ id: string }>;
  assert.deepEqual(empRows.map((r) => r.id), [threadRoot, visibleReply]);
  const empHiddenParent = await threadFetch({ caller_employee_slug: 'bot', parent_message_id: hiddenRoot }, empCtx);
  assert.equal(empHiddenParent.isError, true);

  // 3. Heartbeat prompt omits hidden messages.
  const hb = await buildHeartbeatPrompt(employeeId);
  const hbIds = hb.context.recent_messages.map((m) => m.id);
  assert.ok(!hbIds.includes(hiddenReply), 'heartbeat prompt omits hidden reply');
  assert.ok(!hbIds.includes(hiddenRoot), 'heartbeat prompt omits hidden root');

  // 4. Team context omits hidden messages.
  const tc = await getTeamContext({ org_id: orgId, user_id: owner, role: 'owner' }, { team_id: teamId, include_recent_messages: true });
  assert.equal(tc.status, 'resolved');
  const tcIds = tc.work.recent_messages.map((m) => m.id);
  assert.ok(!tcIds.includes(hiddenReply), 'team context omits hidden reply');
  assert.ok(!tcIds.includes(hiddenRoot), 'team context omits hidden root');

  // 5. Defty thread-follow ignores another member's hidden approval step and keeps following.
  const deftyFollows = await shouldFollowThread({
    orgId, spaceId: publicSpace, triggerMessageId: deftyFollowUp,
    spaceType: 'public', parentId: deftyRoot, authorId: owner,
    content: 'Make it shorter please', mentionsHuman: false,
  });
  assert.equal(deftyFollows, true, 'hidden work-step row must not break Defty thread follow-up');

  // 6. Employee thread-follow ignores another member's hidden approval step and keeps following.
  const prevFlag = process.env.DEFT_AGENT_THREAD_FOLLOW;
  process.env.DEFT_AGENT_THREAD_FOLLOW = 'true';
  try {
    const empFollow = await resolveEmployeeThreadFollowTarget({
      orgId, spaceId: publicSpace, spaceType: 'public', parentId: empRoot,
      actorUserId: owner, actorIsAgent: false, content: 'Add the timeline too',
      excludeMessageId: empFollowUp,
    });
    assert.equal(empFollow.followEmployeeId, employeeId, `expected follow, got ${empFollow.reason}`);
  } finally {
    if (prevFlag === undefined) delete process.env.DEFT_AGENT_THREAD_FOLLOW;
    else process.env.DEFT_AGENT_THREAD_FOLLOW = prevFlag;
  }
});

test('excerpts in heartbeat, team context, people graph, tags, and search use plain whole characters and reader-scoped mentions', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { buildHeartbeatPrompt } = await import('../src/lib/heartbeat-prompt.js');
  const { getTeamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const { extractExpertise } = await import('../src/services/people-graph.js');
  const { tagRoutes } = await import('../src/routes/tags.js');
  const { searchRoutes } = await import('../src/routes/search.js');

  // 1. Heartbeat prompt recent_messages excerpt.
  const hb = await buildHeartbeatPrompt(employeeId);
  const hbMsg = hb.context.recent_messages.find((m) => m.id === longChatMsg);
  assert.ok(hbMsg, 'heartbeat includes rich message');
  assert.doesNotMatch(hbMsg.content, RAW_MARKUP, 'heartbeat strips HTML and mention tokens');
  assert.doesNotMatch(hbMsg.content, LONE_SURROGATE, 'heartbeat cuts on whole characters');
  assert.ok(hbMsg.content.includes('Review Q&A with @Ana Owner'), hbMsg.content);

  // 2. Team context recent_messages preview: guest sees @Ana Owner and @Person (not SecretColleague).
  const guestTc = await getTeamContext({ org_id: orgId, user_id: guest, role: 'guest' }, { team_id: teamId, include_recent_messages: true });
  assert.equal(guestTc.status, 'resolved');
  const guestMsg = guestTc.work.recent_messages.find((m) => m.id === longChatMsg);
  assert.ok(guestMsg, 'team context includes rich message for guest');
  assert.doesNotMatch(guestMsg.preview, RAW_MARKUP, 'team context strips HTML and mention tokens');
  assert.doesNotMatch(guestMsg.preview, LONE_SURROGATE, 'team context cuts on whole characters');
  assert.ok(guestMsg.preview.includes('@Ana Owner'), guestMsg.preview);
  assert.ok(guestMsg.preview.includes('@Person'), guestMsg.preview);
  assert.ok(!guestMsg.preview.includes('SecretColleague'), guestMsg.preview);

  const memberTc = await getTeamContext({ org_id: orgId, user_id: owner, role: 'owner' }, { team_id: teamId, include_recent_messages: true });
  assert.equal(memberTc.status, 'resolved');
  const memberMsg = memberTc.work.recent_messages.find((m) => m.id === longChatMsg);
  assert.ok(memberMsg?.preview.includes('@SecretColleague'), memberMsg?.preview);

  // 3. People graph extractExpertise prompt receives plain whole-character excerpts.
  capturedPrompts.length = 0;
  await extractExpertise(orgId);
  assert.ok(capturedPrompts.length > 0, 'extractExpertise called llm');
  const promptText = capturedPrompts.join('\n');
  assert.ok(promptText.includes('Review Q&A'), promptText);
  assert.doesNotMatch(promptText, RAW_MARKUP, promptText);
  assert.ok(promptText.includes('with @Person and @Person'), promptText);
  assert.doesNotMatch(promptText, /HIDDEN_(?:STEP|ROOT)_SECRET/, 'work steps teach nothing about a person');
  assert.doesNotMatch(promptText, LONE_SURROGATE, 'people-graph cuts on whole characters');

  // 4. Tags route message preview: plain words, whole characters, reader-scoped mentions.
  const callTags = async (uid: string, role: string) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: uid, org_id: orgId, email: `${uid}@example.test`, role, sid: `arw-${uid}` } as any);
      await next();
    });
    app.route('/api/tags', tagRoutes);
    const res = await app.request(`/api/tags/${tagId}/entities`);
    assert.equal(res.status, 200);
    return (await res.json()) as Array<{ entity_id: string; title: string }>;
  };
  const guestTagRes = await callTags(guest, 'guest');
  const guestTagged = guestTagRes.find((e) => e.entity_id === tagMessageId)?.title ?? '';
  assert.doesNotMatch(guestTagged, RAW_MARKUP, guestTagged);
  assert.doesNotMatch(guestTagged, LONE_SURROGATE, guestTagged);
  assert.ok(guestTagged.includes('Check R&D with @Ana Owner and @Person'), guestTagged);
  assert.ok(!guestTagged.includes('SecretColleague'), guestTagged);

  const memberTagRes = await callTags(owner, 'owner');
  const memberTagged = memberTagRes.find((e) => e.entity_id === tagMessageId)?.title ?? '';
  assert.ok(memberTagged.includes('@SecretColleague'), memberTagged);

  // 5. Search route privateNotes summary: plain words, whole characters.
  const searchApp = new Hono();
  searchApp.use('*', async (c, next) => {
    c.set('user', { id: owner, org_id: orgId, email: `${owner}@example.test`, role: 'owner', sid: `arw-search` } as any);
    await next();
  });
  searchApp.route('/api/search', searchRoutes);
  const searchToken = `arwsearch${orgId.slice(0, 8)}`;
  const searchRes = await searchApp.request(`/api/search?q=${encodeURIComponent(searchToken)}`);
  assert.equal(searchRes.status, 200);
  const searchJson = (await searchRes.json()) as { privateNotes: Array<{ id: string; summary: string | null }> };
  const noteHit = searchJson.privateNotes.find((n) => n.id === docId);
  assert.ok(noteHit && noteHit.summary, `expected privateNotes hit, got ${JSON.stringify(searchJson.privateNotes)}`);
  assert.doesNotMatch(noteHit.summary, LONE_SURROGATE, noteHit.summary);
  assert.ok(noteHit.summary.includes('Notes & <b>typed</b> &amp; text'), noteHit.summary);
});

test('team context names a mention only as the caller may read it and everyone who reads the answer may see it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);
  const { getTeamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const [project, task, page, message] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Rollout',$3,$4)", [project, orgId, `R${project.slice(0, 5).toUpperCase()}`, owner]);
  await q("INSERT INTO tasks(id,org_id,project_id,title,number,created_by) VALUES($1,$2,$3,'Draft the rollout note',1,$4)", [task, orgId, project, owner]);
  await q("INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,content) VALUES($1,$2,'org','concept','Rollout basics',$3,'Text')", [page, orgId, `arw-${page}`]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES($1,$2,$3,$4,$5,'{}'::jsonb,NOW())",
    [message, orgId, publicSpace, owner, `<p>See [[deft:task:${task}]] and [[deft:wiki_page:${page}]] with [[deft:person:${hiddenColleague}]]</p>`]);
  const preview = async (more: Partial<Parameters<typeof getTeamContext>[0]>) => {
    const answer = await getTeamContext({ org_id: orgId, user_id: owner, role: 'owner', ...more }, { team_id: teamId, include_recent_messages: true });
    assert.equal(answer.status, 'resolved');
    return answer.work.recent_messages.find((row) => row.id === message)?.preview ?? '';
  };
  try {
    const whole = await preview({});
    assert.match(whole, /Draft the rollout note/);
    assert.match(whole, /Rollout basics/);
    assert.match(whole, /@SecretColleague/);

    const noTasks = await preview({ can_read_tasks: false });
    assert.match(noTasks, /See @Task and /);
    assert.match(noTasks, /Rollout basics/);
    const noWiki = await preview({ can_read_wiki: false });
    assert.match(noWiki, /Draft the rollout note/);
    assert.match(noWiki, / and @Wiki with /);

    const withGuest = await preview({ audience: {
      orgId, conversationId: publicSpace, askerId: owner, shared: true, readerIds: [guest, owner].sort(), narrowReaderIds: [guest], agentProjectScopes: [],
    } });
    assert.match(withGuest, /See @Task and /);
    assert.match(withGuest, / with @Person$/);
    assert.doesNotMatch(withGuest, /Draft the rollout note|SecretColleague/);
  } finally {
    await q('DELETE FROM messages WHERE id = $1', [message]);
    await q('DELETE FROM wiki_pages WHERE id = $1', [page]);
    await q('DELETE FROM tasks WHERE id = $1', [task]);
    await q('DELETE FROM projects WHERE id = $1', [project]);
  }
});

test('of two agents on one account, each is told the names its own projects allow', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);
  const { buildHeartbeatPrompt } = await import('../src/lib/heartbeat-prompt.js');
  const { teamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const [project, otherProject, task, message, limited] = Array.from({ length: 5 }, () => randomUUID());
  for (const id of [project, otherProject]) {
    await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Rollout',$3,$4)", [id, orgId, `R${id.slice(0, 5).toUpperCase()}`, owner]);
  }
  await q("INSERT INTO tasks(id,org_id,project_id,title,number,created_by) VALUES($1,$2,$3,'Draft the rollout note',1,$4)", [task, orgId, project, owner]);
  await q(
    `INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,is_active,heartbeat_enabled,space_ids,project_ids,created_by)
     VALUES($1,$2,$3,'Older Bot',$4,'custom','Test.','conservative',true,true,false,$5::text[],$6::text[],$7)`,
    [limited, orgId, shadow, `arw-older-${limited.slice(0, 8)}`, [publicSpace], [otherProject], owner]);
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES($1,$2,$3,$4,$5,'{}'::jsonb,NOW())",
    [message, orgId, publicSpace, owner, `<p>See [[deft:task:${task}]] today</p>`]);
  try {
    const prompt = JSON.stringify(await buildHeartbeatPrompt(limited));
    assert.match(prompt, /See @Task today/);
    assert.doesNotMatch(prompt, /Draft the rollout note/);
    const answer = await teamContext({ team_id: teamId, include_recent_messages: true },
      { org_id: orgId, employee_id: limited } as Parameters<typeof teamContext>[1]);
    const text = JSON.stringify(answer);
    assert.match(text, /See @Task today/);
    assert.doesNotMatch(text, /Draft the rollout note/);
  } finally {
    await q('DELETE FROM messages WHERE id = $1', [message]);
    await q('DELETE FROM agent_employees WHERE id = $1', [limited]);
    await q('DELETE FROM tasks WHERE id = $1', [task]);
    await q('DELETE FROM projects WHERE id = ANY($1)', [[project, otherProject]]);
  }
});

test('an agent is told the name of a document only while it may read documents', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);
  const { buildHeartbeatPrompt } = await import('../src/lib/heartbeat-prompt.js');
  const { teamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const { resolveNativeMentions } = await import('../src/lib/native-mentions.js');
  const { nativeMentionRef } = await import('@deft/shared');
  const [message, reads, plain] = [randomUUID(), randomUUID(), randomUUID()];
  const mentionsWere = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const title = `Doc arwsearch${orgId.slice(0, 8)}`;
  const addAccess = (id: string, scopes: string[]) => q(
    `INSERT INTO mcp_tokens(id,org_id,agent_employee_id,principal_kind,name,token_hash,token_prefix,scopes,created_by)
     VALUES($1,$2,$3,'agent','Test',$1,$4,$5::text[],$6)`, [id, orgId, employeeId, id.slice(0, 8), scopes, owner]);
  const heartbeat = async () => JSON.stringify(await buildHeartbeatPrompt(employeeId));
  const team = async (scopes?: string[]) => JSON.stringify(await teamContext({ team_id: teamId, include_recent_messages: true },
    { org_id: orgId, employee_id: employeeId, ...(scopes ? { scopes } : {}) } as Parameters<typeof teamContext>[1]));
  const named = (text: string) => (text.includes(`See @${title} today`) ? 'name' : text.includes('See @Document today') ? 'kind' : text);
  try {
    await q('INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role,added_by) VALUES($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), orgId, driveId, 'user', shadow, 'view', owner]);
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES($1,$2,$3,$4,$5,'{}'::jsonb,NOW())",
      [message, orgId, publicSpace, owner, `<p>See [[deft:document:${docId}]] today</p>`]);
    const [known] = await resolveNativeMentions({ orgId, userId: shadow, employeeId }, [nativeMentionRef('document', docId)]);
    assert.equal(known?.label, title, 'the agent itself can open the document');

    // Its team's context goes by the key that asks.
    assert.equal(named(await team(['read:workspace'])), 'name');
    assert.equal(named(await team([])), 'kind');
    assert.equal(named(await team()), 'kind', 'a key without a list of rights');

    // Its regular prompt is made for all of its keys.
    assert.equal(named(await heartbeat()), 'kind', 'no key');
    await addAccess(reads, ['read:workspace']);
    assert.equal(named(await heartbeat()), 'name');
    await addAccess(plain, []);
    assert.equal(named(await heartbeat()), 'kind', 'one of two keys may not');
    await q('UPDATE mcp_tokens SET revoked_at = now() WHERE id = $1', [plain]);
    assert.equal(named(await heartbeat()), 'name');
    await q('UPDATE agent_employees SET mcp_token_hash = $2 WHERE id = $1', [employeeId, `older-${employeeId}`]);
    assert.equal(named(await heartbeat()), 'kind', 'an older key is on');
  } finally {
    if (mentionsWere === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentionsWere;
    await q('UPDATE agent_employees SET mcp_token_hash = NULL WHERE id = $1', [employeeId]);
    await q('DELETE FROM mcp_tokens WHERE id = ANY($1)', [[reads, plain]]);
    await q('DELETE FROM messages WHERE id = $1', [message]);
    await q('DELETE FROM drive_members WHERE drive_id = $1', [driveId]);
  }
});

test('documents of a team, in a project update and in the mentions stay without a name for an agent that may not read documents', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);
  const { teamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const { agentNativeMentionsSearch, agentNativeMentionsResolve } = await import('../src/lib/mcp-tools/native-mentions.js');
  const { nativeMentionRef } = await import('@deft/shared');
  const note = randomUUID(), moved = randomUUID();
  const { latestProjectUpdateText } = await import('../src/lib/project-updates.js');
  const { nativeMentionAgentSourceContext, rightsOfKey } = await import('../src/lib/native-mention-agent-reads.js');
  const [link, project, update, access] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const mentionsWere = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const title = `Doc arwsearch${orgId.slice(0, 8)}`;
  type Rights = { token_id?: string; scopes?: string[] };
  const older: Rights = {};
  const without: Rights = { token_id: access, scopes: ['read:wiki', 'read:tasks', 'read:messages'] };
  const withRight: Rights = { token_id: access, scopes: ['read:workspace'] };
  const ctx = (own: Rights) => ({ org_id: orgId, employee_id: employeeId, employee_slug: '', trust_level: 'conservative', ...own }) as Parameters<typeof teamContext>[1];
  const tells = {
    team: async (own: Rights) => JSON.stringify(await teamContext({ team_id: teamId }, ctx(own))),
    search: async (own: Rights) => JSON.stringify(await agentNativeMentionsSearch({ query: 'arwsearch' }, ctx(own))),
    resolve: async (own: Rights) => {
      const answer = await agentNativeMentionsResolve({ refs: [nativeMentionRef('document', docId)] }, ctx(own));
      assert.doesNotMatch(JSON.stringify(answer), /current_source|Notes &/);
      return JSON.stringify(answer);
    },
    source: async (own: Rights) => JSON.stringify(await nativeMentionAgentSourceContext({ orgId, userId: shadow, employeeId }, `See [[deft:document:${docId}]]`, rightsOfKey(own))),
    update: async () => (await latestProjectUpdateText({ orgId, userId: shadow, role: 'member' } as Parameters<typeof latestProjectUpdateText>[0], project, { employeeId }))?.note ?? 'no update',
  };
  try {
    await q('INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role,added_by) VALUES($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), orgId, driveId, 'user', shadow, 'view', owner]);
    await q("INSERT INTO team_resources(id,org_id,team_id,resource_type,resource_id,created_by) VALUES($1,$2,$3,'document',$4,$5)", [link, orgId, teamId, docId, owner]);
    await q("INSERT INTO note_document_map(id,org_id,source_type,source_id,target_type,target_id) VALUES($1,$2,'note',$3,'document',$4)", [randomUUID(), orgId, note, docId]);
    await q("INSERT INTO team_resources(id,org_id,team_id,resource_type,resource_id,created_by,label) VALUES($1,$2,$3,'note',$4,$5,'Moved note')", [moved, orgId, teamId, note, owner]);
    await q("INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Rollout',$3,$4)", [project, orgId, `R${project.slice(0, 5).toUpperCase()}`, owner]);
    await q("INSERT INTO project_updates(id,org_id,project_id,author_id,health,note) VALUES($1,$2,$3,$4,'on_track',$5)", [update, orgId, project, owner, `<p>See [[deft:document:${docId}]] today</p>`]);

    const told: Record<string, boolean[]> = {};
    for (const name of ['team', 'search', 'resolve', 'source'] as const) {
      told[name] = [];
      for (const own of [withRight, without, older]) told[name]!.push((await tells[name](own)).includes(title));
    }
    // An update is told to the agent, not to one of its keys.
    told.update = [];
    await q(`INSERT INTO mcp_tokens(id,org_id,agent_employee_id,principal_kind,name,token_hash,token_prefix,scopes,created_by)
      VALUES($1,$2,$3,'agent','Test',$1,$4,$5::text[],$6)`, [access, orgId, employeeId, access.slice(0, 8), ['read:workspace'], owner]);
    told.update.push((await tells.update()).includes(title));
    await q("UPDATE mcp_tokens SET scopes = '{}' WHERE id = $1", [access]);
    told.update.push((await tells.update()).includes(title));
    await q('DELETE FROM mcp_tokens WHERE id = $1', [access]);
    told.update.push(await tells.update() !== 'See @Document today');
    const only = [true, false, false];
    assert.deepEqual(told, { team: only, search: only, resolve: only, source: only, update: only });
    assert.match(await tells.team(withRight), /Moved note/);
    assert.doesNotMatch(await tells.team(older), /Moved note/);
  } finally {
    if (mentionsWere === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = mentionsWere;
    await q('DELETE FROM mcp_tokens WHERE id = $1', [access]);
    await q('DELETE FROM project_updates WHERE id = $1', [update]);
    await q('DELETE FROM projects WHERE id = $1', [project]);
    await q('DELETE FROM team_resources WHERE id = ANY($1)', [[link, moved]]);
    await q('DELETE FROM note_document_map WHERE org_id = $1 AND source_id = $2', [orgId, note]);
    await q('DELETE FROM drive_members WHERE drive_id = $1', [driveId]);
  }
});

test('send_message and message_post refuse hidden work-step reply targets like missing parents while normal replies work', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { humanMessagePost, humanSendMessage } = await import('../src/lib/mcp-tools/human/domains/chat.js');
  const { executeSendMessage, messagePost, postingOnlyTargetRefusal, sendMessage } = await import('../src/lib/mcp-tools/writes.js');
  const { POST_MESSAGES_ONLY_MARKER } = await import('../src/lib/agent-posting-only.js');

  const q = (text: string, values: unknown[] = []) => client!.query(text, values);
  const missingId = randomUUID();
  const slug = `arw-bot-${employeeId.slice(0, 8)}`;
  const humanCtx = { org_id: orgId, user_id: owner, role: 'owner' as const, scopes: ['read:messages', 'write:messages'] };
  const empCtx = { org_id: orgId, employee_id: employeeId, employee_slug: slug, trust_level: 'autonomous' as const };
  const createdIds: string[] = [];

  try {
    // 1. Human message_post (parent_id) and send_message (thread_id) refuse hidden work steps like missing parents.
    const humanPostMissing = await humanMessagePost({ space_id: publicSpace, parent_id: missingId, content: 'SHOULD_NOT_SEND_hmp_missing' }, humanCtx);
    assert.equal(humanPostMissing.isError, true);
    for (const targetId of [hiddenRoot, hiddenReply]) {
      const res = await humanMessagePost({ space_id: publicSpace, parent_id: targetId, content: `SHOULD_NOT_SEND_hmp_${targetId}` }, humanCtx);
      assert.equal(res.isError, true, `human message_post must refuse ${targetId}`);
      assert.equal(res.content[0]?.text, humanPostMissing.content[0]?.text);
    }

    const humanSendMissing = await humanSendMessage({ thread_id: missingId, content: 'SHOULD_NOT_SEND_hsm_missing' }, humanCtx);
    assert.equal(humanSendMissing.isError, true);
    for (const targetId of [hiddenRoot, hiddenReply]) {
      const res = await humanSendMessage({ thread_id: targetId, content: `SHOULD_NOT_SEND_hsm_${targetId}` }, humanCtx);
      assert.equal(res.isError, true, `human send_message must refuse ${targetId}`);
      assert.equal(res.content[0]?.text, humanSendMissing.content[0]?.text);
    }

    // 2. Employee send_message (thread_id), executeSendMessage, postingOnlyTargetRefusal, and message_post (parent_id).
    const empSendMissing = await sendMessage({ caller_employee_slug: slug, target: { thread_id: missingId }, content: 'SHOULD_NOT_SEND_esm_missing' }, empCtx);
    assert.equal(empSendMissing.isError, true);
    for (const targetId of [hiddenRoot, hiddenReply]) {
      const res = await sendMessage({ caller_employee_slug: slug, target: { thread_id: targetId }, content: `SHOULD_NOT_SEND_esm_${targetId}` }, empCtx);
      assert.equal(res.isError, true, `employee send_message must refuse ${targetId}`);
      assert.equal(res.content[0]?.text, empSendMissing.content[0]?.text);
    }

    const execSendMissing = await executeSendMessage({ orgId, spaceId: publicSpace, content: 'SHOULD_NOT_SEND_exec_missing', parentId: missingId, ctx: empCtx }, { skipReceipt: true });
    assert.equal(execSendMissing.isError, true);
    for (const targetId of [hiddenRoot, hiddenReply]) {
      const res = await executeSendMessage({ orgId, spaceId: publicSpace, content: `SHOULD_NOT_SEND_exec_${targetId}`, parentId: targetId, ctx: empCtx }, { skipReceipt: true });
      assert.equal(res.isError, true, `executeSendMessage must refuse ${targetId}`);
      assert.equal(res.content[0]?.text, execSendMissing.content[0]?.text.replace(missingId, targetId));
    }

    const empPostMissing = await messagePost({ caller_employee_slug: slug, space_id: publicSpace, parent_id: missingId, content: 'SHOULD_NOT_SEND_emp_missing' }, empCtx);
    assert.equal(empPostMissing.isError, true);
    for (const targetId of [hiddenRoot, hiddenReply]) {
      const res = await messagePost({ caller_employee_slug: slug, space_id: publicSpace, parent_id: targetId, content: `SHOULD_NOT_SEND_emp_${targetId}` }, empCtx);
      assert.equal(res.isError, true, `employee message_post must refuse ${targetId}`);
      assert.equal(res.content[0]?.text, empPostMissing.content[0]?.text.replace(missingId, targetId));
    }

    // Posting-only pre-check also treats hidden thread_id identically to a missing thread_id.
    await q('UPDATE agent_employees SET disabled_tools = $2::text[] WHERE id = $1', [employeeId, [POST_MESSAGES_ONLY_MARKER]]);
    try {
      const missingRefusal = await postingOnlyTargetRefusal('send_message', { target: { thread_id: missingId } }, empCtx);
      assert.equal(missingRefusal, 'send_message: thread_id not found');
      for (const targetId of [hiddenRoot, hiddenReply]) {
        assert.equal(await postingOnlyTargetRefusal('send_message', { target: { thread_id: targetId } }, empCtx), missingRefusal);
      }
    } finally {
      await q("UPDATE agent_employees SET disabled_tools = '{}'::text[] WHERE id = $1", [employeeId]);
    }

    // No orphaned replies or queued actions were created for any refused target.
    const orphans = await q(
      `SELECT count(*)::int AS n FROM messages
       WHERE org_id = $1 AND (parent_id = ANY($2) OR content LIKE 'SHOULD_NOT_SEND_%')`,
      [orgId, [hiddenRoot, hiddenReply, missingId]],
    );
    assert.equal(orphans.rows[0].n, 0, 'no orphaned reply may be stored');

    // 3. Normal replies to visible root and visible reply remain unchanged.
    for (const targetId of [threadRoot, visibleReply]) {
      const hPost = await humanMessagePost({ space_id: publicSpace, parent_id: targetId, content: `human post reply ${targetId}` }, humanCtx);
      assert.notEqual(hPost.isError, true, hPost.content[0]?.text);
      const hPostId = JSON.parse(hPost.content[0]!.text).id as string;
      createdIds.push(hPostId);

      const hSend = await humanSendMessage({ thread_id: targetId, content: `human send reply ${targetId}` }, humanCtx);
      assert.notEqual(hSend.isError, true, hSend.content[0]?.text);
      const hSendId = JSON.parse(hSend.content[0]!.text).id as string;
      createdIds.push(hSendId);

      const ePost = await messagePost({ caller_employee_slug: slug, space_id: publicSpace, parent_id: targetId, content: `emp post reply ${targetId}` }, empCtx);
      assert.notEqual(ePost.isError, true, ePost.content[0]?.text);
      const ePostId = JSON.parse(ePost.content[0]!.text).id as string;
      createdIds.push(ePostId);

      const eSend = await sendMessage({ caller_employee_slug: slug, target: { thread_id: targetId }, content: `emp send reply ${targetId}` }, empCtx);
      assert.notEqual(eSend.isError, true, eSend.content[0]?.text);
      const eSendId = JSON.parse(eSend.content[0]!.text).message_id as string;
      createdIds.push(eSendId);
    }

    const stored = await q('SELECT id, parent_id FROM messages WHERE id = ANY($1::text[])', [createdIds]);
    assert.equal(stored.rows.length, createdIds.length);
    for (const row of stored.rows) {
      assert.equal(row.parent_id, threadRoot, `reply ${row.id} should attach to visible thread root`);
    }
  } finally {
    await q('DELETE FROM action_receipts WHERE org_id = $1', [orgId]).catch(() => undefined);
    await q('DELETE FROM agent_actions WHERE org_id = $1', [orgId]).catch(() => undefined);
    await q('DELETE FROM job_queue WHERE org_id = $1', [orgId]).catch(() => undefined);
    await q('DELETE FROM notifications WHERE org_id = $1', [orgId]).catch(() => undefined);
    await q('DELETE FROM thread_reads WHERE parent_message_id = ANY($1)', [[threadRoot, hiddenRoot, hiddenReply]]).catch(() => undefined);
    await q(`DELETE FROM messages WHERE org_id = $1 AND (id = ANY($2::text[]) OR content LIKE 'SHOULD_NOT_SEND_%')`, [orgId, createdIds]).catch(() => undefined);
  }
});
