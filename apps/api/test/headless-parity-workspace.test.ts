import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {db} from '../src/lib/db.js';
import {humanTaskQuery} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {humanSearch} from '../src/lib/mcp-tools/human/domains/search.js';
import {humanMemoryRecall, humanPlatformContext, humanWikiUpsert} from '../src/lib/mcp-tools/human/domains/knowledge.js';
import {humanAttentionDigest, humanActivityQuery} from '../src/lib/mcp-tools/human/domains/triage.js';
import {humanMemberList, humanMemberGet, humanResolveMember, humanSpaceGet, humanSpaceList, humanResolveSpace,
  humanTeamList, humanTeamGet, humanTeamContext, humanTeamWorkload} from '../src/lib/mcp-tools/human/domains/people.js';
import {humanMessagePost, humanMessagesRecent, humanMessagesSearch, humanSendMessage} from '../src/lib/mcp-tools/human/domains/chat.js';

const ctx = {org_id: 'org', user_id: 'writer', role: 'owner' as const,
  scopes: ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'write:messages']};

for (const scopes of [['read:workspace'], ctx.scopes]) {
  test('inactive workspace access stops before resolving retained rooms and leads with ' + scopes.join(', '), async t => {
    const queries: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      queries.push(q.text);
      if (q.text.includes('from "space_members"')) return {rows: [['retained']]};
      if (q.text.includes('from "orgs"') && !q.text.includes('is_active')) return {rows: [['org', 'Private']]};
      return {rows: []};
    });
    const viewer = {...ctx, scopes};
    for (const args of [{space_id: 'room'}, {include_recent: true}]) {
      queries.length = 0;
      const result = await humanAttentionDigest(args, viewer);
      assert.notEqual(result.isError, true);
      const digest = JSON.parse(result.content[0]!.text);
      assert.deepEqual(digest, {generated_at: new Date(digest.generated_at).toISOString(),
        scopes_used: scopes.filter(s => ['read:workspace', 'read:tasks', 'read:messages'].includes(s)),
        workspace: {}, unread_messages: [], mentions: [], assigned_tasks: [], overdue_tasks: [],
        upcoming_events: [], pending_approvals: [], recommended_next_actions: []});
      assert.equal(queries.length, 1);
      assert.match(queries[0]!, /org_members.*is_active/s);
    }
    for (const call of [
      () => humanPlatformContext({trigger: {space_id: 'room', triggering_message_id: 'message'}}, viewer),
      () => humanTeamList({}, viewer), () => humanTeamGet({team_id: 'team'}, viewer),
      () => humanTeamContext({team_id: 'team'}, viewer),
    ]) {
      queries.length = 0;
      const result = await call();
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.content[0]!.text, /Private|room|message/);
      assert.equal(queries.length, 1);
      assert.match(queries[0]!, /org_members.*is_active/s);
    }
  });
}

test('space members and counts use active targets and current viewer email access', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: q.text.includes('SELECT s.id') ? [{id: 'room'}] : []};
  });
  await humanSpaceGet({space_id: 'room'}, ctx);
  assert.match(queries[1]!, /JOIN org_members .*user_id = (u\.id|sm\.user_id).*is_active/s);
  assert.match(queries[1]!, /CASE WHEN .*role.*email/s);
  assert.match(queries[1]!, /agent_employees.*is_active.*is_deleted/s);
  assert.equal(queries.length, 2);
  await humanSpaceList({}, ctx);
  assert.match(queries.at(-1)!, /JOIN org_members .*user_id = (u\.id|sm\.user_id).*is_active/s);
});

test('member lookup, workload and activity require a live caller in the data statement', async t => {
  let query = '';
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    query = q.text;
    return {rows: []};
  });
  for (const call of [() => humanMemberList({}, ctx), () => humanMemberGet({user_id: 'peer'}, ctx),
    () => humanResolveMember({query: 'peer'}, ctx), () => humanTeamWorkload({}, ctx), () => humanActivityQuery({}, ctx)]) {
    await call();
    assert.match(query, /live_reader\.is_active/);
  }
});

test('opposite first contacts take the same transaction lock before a separate room lookup', async t => {
  const locks: unknown[] = [];
  const steps: string[] = [];
  const writes: string[] = [];
  let org = '', sender = '', target = '';
  async function query(q: {text: string}, values: unknown[], inside: boolean) {
    const sql = q.text.trim().replace(/\s+/g, ' ');
    if (/\b(insert|update|delete|merge)\b/i.test(sql)) writes.push(sql);
    if (inside && ['begin','rollback','commit'].includes(sql)) {
      steps.push(sql);
      return {rows: []};
    }
    if (sql.includes('join "mcp_tokens"')) {
      assert.match(sql, /"mcp_tokens"\."revoked_at" is null/);
      assert.deepEqual(values, [org,sender,ctx.role,true,'token-'+org+'-'+sender,'human']);
      assert.equal(sql.endsWith('for share'), inside);
      steps.push(inside ? 'authority' : 'credential');
      return {rows: [[ctx.scopes]]};
    }
    if (!inside) {
      if (sql.includes('from "users" left join "org_members"')) {
        steps.push('viewer');
        return {rows: [[ctx.role,'human',false]]};
      }
      if (sql.includes('FROM org_members om')) {
        assert.equal(values[0], org);
        assert.ok(values.includes(target));
        steps.push('resolve');
        return {rows: [{id: target, name: 'Peer', email: null}]};
      }
      assert.match(sql, /from "org_members".*"is_active"/);
      assert.deepEqual(values.slice(0,3), [org,sender,true]);
      steps.push('membership');
      return {rows: [['membership',ctx.role]]};
    }
    if (sql.includes('set_config')) {
      assert.match(sql, /lock_timeout.*1500.*statement_timeout.*10000/);
      steps.push('setup');
      return {rows: []};
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      assert.match(sql, /^SELECT pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)$/);
      assert.deepEqual(values, [JSON.stringify(['human-dm',org,'other','writer'])]);
      locks.push(values[0]);
      steps.push('pair');
      return {rows: []};
    }
    if (sql.includes('from "users"')) {
      assert.match(sql, /from "org_members".*"org_id".*order by "users"\."id" for share$/);
      assert.deepEqual(values, [sender,target,org]);
      steps.push('users');
      return {rows: [['other'],['writer']]};
    }
    if (sql.includes('from "org_members"') || sql.includes('from "agent_employees"')) {
      const employees = sql.includes('from "agent_employees"');
      assert.match(sql, /"org_id".*"user_id" in .*order by .* for share$/);
      assert.deepEqual(values, [org,sender,target]);
      steps.push(employees ? 'employees' : 'members');
      return {rows: employees ? [] : [['other'],['writer']]};
    }
    if (sql.includes('FROM org_members sender')) {
      assert.ok(inside);
      assert.match(sql, /agent_employees.*is_active.*is_deleted.*FOR SHARE/s);
      assert.match(sql, /sender\.is_active.*recipient\.is_active.*FOR SHARE OF sender, recipient$/);
      assert.deepEqual(values.slice(0,3), [org,sender,target]);
      steps.push('participants');
      return {rows: [{sender_name: 'A', recipient_name: 'B'}]};
    }
    assert.ok(inside);
    assert.match(sql, /FROM spaces s .*FOR SHARE OF s FOR KEY SHARE OF mine, theirs NOWAIT$/);
    assert.deepEqual(values, [sender,target,org]);
    steps.push('room');
    throw new Error('stop at room lookup');
  }
  t.mock.method(pg.Pool.prototype, 'query', (q: {text:string}, values: unknown[]) => query(q,values,false));
  Object.defineProperty(db.$client, 'connect', {configurable:true, value: async () => ({
    query: (q: {text:string}, values: unknown[]) => query(q,values,true),
    release() { steps.push('release'); },
  })});
  t.after(() => { Reflect.deleteProperty(db.$client, 'connect'); });
  for (const [org_id, user_id] of [['org','writer'], ['org','other'], ['second','other']] as const) {
    org = org_id;
    sender = user_id;
    target = user_id === 'writer' ? 'other' : 'writer';
    const input = {user_id: target, content: 'Hi'};
    const actor = {...ctx, org_id, user_id};
    assert.deepEqual(await humanSendMessage(input, actor),
      {isError:true,content:[{type:'text',text:'FORBIDDEN: Invalid connection'}]});
    assert.deepEqual(steps.splice(0), ['membership']);
    await assert.rejects(humanSendMessage(input, {...actor,principal_kind:'human',token_id:'token-'+org+'-'+sender}), /FROM spaces s/);
    assert.deepEqual(steps.splice(0), ['credential','viewer','resolve','begin','setup','pair','users','members',
      'employees','authority','participants','room','rollback','release']);
  }
  assert.deepEqual(writes, []);
  assert.equal(locks.length, 3);
  assert.ok(locks[0]);
  assert.equal(locks[0], locks[1]);
  assert.notEqual(locks[1], locks[2]);
});

for (const state of ['private', 'archived', 'archived during preparation']) {
  test('room and thread checks when ' + state, async t => {
    const sealed = state === 'private';
    const archived = state === 'archived';
    if (sealed || archived) {
      const actor = {...ctx,principal_kind:'human' as const,token_id:'token'};
      const steps: string[] = [], writes: string[] = [];
      let parentReads = 0, wakeReads = 0;
      t.mock.method(db, 'transaction', async () => assert.fail('Refusal must precede delivery locks'));
      t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
        const sql = q.text.trim();
        if (/\b(insert|update|delete|merge)\b/i.test(sql)) writes.push(sql);
        if (sql.includes('join "mcp_tokens"')) {
          assert.deepEqual(values, [ctx.org_id,ctx.user_id,ctx.role,true,actor.token_id,'human']);
          steps.push('credential');
          return {rows: [[actor.scopes]]};
        }
        if (sql.includes('WITH RECURSIVE path')) {
          assert.match(sql, /SELECT id, space_id FROM path WHERE parent_id IS NULL/);
          assert.ok(values.includes('parent'));
          parentReads++;
          steps.push('root');
          return {rows: [{id:'parent',space_id:'room'}]};
        }
        if (sql.includes('from "spaces" left join "space_members"')) {
          assert.match(sql, /app_private_defty_seals seal/);
          assert.ok(values.includes(ctx.org_id) && values.includes(ctx.user_id) && values.includes('room'));
          steps.push('room');
          return {rows: [[archived, sealed ? 'agent_conversation' : 'public', sealed, ctx.user_id, sealed ? 'defty' : null, false]]};
        }
        if (sql.includes('app_private_defty_seals')) wakeReads++;
        assert.match(sql, /from "org_members".*"is_active"/s);
        steps.push('membership');
        return {rows: [['membership',ctx.role]]};
      });
      const calls = [
        (who: typeof ctx) => humanMessagePost({space_id:'room',content:'Post'}, who),
        (who: typeof ctx) => humanMessagePost({space_id:'room',parent_id:'parent',content:'Reply'}, who),
        (who: typeof ctx) => humanSendMessage({space_id:'room',content:'Send'}, who),
        (who: typeof ctx) => humanSendMessage({thread_id:'parent',content:'Thread'}, who),
      ];
      for (const [index,call] of calls.entries()) {
        assert.deepEqual(await call(ctx), {isError:true,content:[{type:'text',text:'FORBIDDEN: Invalid connection'}]});
        assert.deepEqual(steps.splice(0), ['membership']);
        const result = await call(actor);
        assert.equal(result.isError, true);
        assert.equal(result.content[0]!.text, archived ? 'This space is archived' : 'Use the reviewed private context turn');
        assert.deepEqual(steps.splice(0), index===3 ? ['credential','root','room'] : ['credential','room']);
      }
      assert.deepEqual(writes, []);
      assert.equal(wakeReads, 0);
      assert.equal(parentReads, 1);
      return;
    }
    let wakeReads = 0;
    let parentReads = 0;
    let inside = false;
    const locks: string[] = [];
    const writes: string[] = [];
    t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
      inside = true;
      try { return await fn(db); } finally { inside = false; }
    });
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      const sql = q.text;
      if (sql.includes('from "messages"') || sql.includes('WITH RECURSIVE up')) parentReads++;
      if (/^(insert|update)/i.test(sql.trim())) writes.push(sql);
      if (inside) { locks.push(sql); return {rows: []}; }
      if (sql.includes('app_private_defty_seals')) {
        wakeReads++;
        return {rows: sealed ? [{id: 'seal'}] : []};
      }
      if (sql.includes('from "space_members"') && sql.includes('"is_archived"')) return {rows: [[archived]]};
      if (sql.includes('from "org_members"')) return {rows: [['membership','member']]};
      if (sql.includes('from "space_members"')) return {rows: [['retained']]};
      if (sql.includes('from "messages"')) return {rows: [['parent','room']]};
      if (sql.includes('from "spaces"')) return {rows: archived && sql.includes('"is_archived"') ? [] : [['room','Room','public']]};
      return {rows: []};
    });
    for (const call of [
      () => humanMessagePost({space_id: 'room', content: 'Post'}, ctx),
      () => humanMessagePost({space_id: 'room', parent_id: 'parent', content: 'Reply'}, ctx),
      () => humanSendMessage({space_id: 'room', content: 'Send'}, ctx),
      () => humanSendMessage({thread_id: 'parent', content: 'Thread'}, ctx),
    ]) {
      const result = await call();
      assert.equal(result.isError, true);
      if (archived) assert.equal(result.content[0]!.text, 'This space is archived');
      if (sealed) assert.match(result.content[0]!.text, /reviewed private context/);
    }
    assert.deepEqual(writes, []);
    if (archived) assert.equal(wakeReads, 0);
    // Only send_message needs a thread lookup to learn the room before its private check.
    if (sealed) assert.equal(parentReads, 1);
    assert.equal(locks.length, sealed || archived ? 0 : 4);
    for (const lock of locks) assert.match(lock, /"spaces"."is_archived".*for share/is);
  });
}

test('active guests get their current role and workspace data without additional identity queries', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (q.text.includes('from "orgs" inner join "org_members"')) return {rows: [['org', 'Workspace', 'writer', 'Me', 'me@example.test', 'guest']]};
    return {rows: []};
  });
  const viewer = {...ctx, scopes: ['read:workspace']};
  for (const call of [() => humanPlatformContext({}, viewer), () => humanAttentionDigest({}, viewer)]) {
    queries.length = 0;
    const result = await call();
    const answer = JSON.parse(result.content[0]!.text);
    const workspace = answer.workspace ?? answer;
    assert.deepEqual(workspace.org, {id: 'org', name: 'Workspace'});
    assert.equal(workspace.user.email, 'me@example.test');
    if (answer.user) assert.equal(answer.user.role, 'guest');
    assert.equal(queries.filter(q => q.includes('from "orgs" inner join "org_members"')).length, 1);
    assert.ok(!queries.some(q => q.startsWith('select "id", "name", "email" from "users"')));
  }
});

for (const [label, call] of [
  ['wiki recall', () => humanMemoryRecall({query: 'Example', space_id: 'room'}, ctx)],
  ['search', () => humanSearch({query: 'Example'}, ctx)],
  ['compact tasks', () => humanTaskQuery({project_id: 'lead'}, ctx)],
  ['recent messages', () => humanMessagesRecent({space_name: 'retained'}, ctx)],
  ['digest filter', () => humanAttentionDigest({space_name: 'retained'}, {...ctx, scopes: ['read:messages']})],
] as const) {
  test(label + ' gates delegated reads before looking up retained links', async t => {
    const queries: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      queries.push(q.text);
      return {rows: []};
    });
    const answer = await call();
    if (label === 'digest filter') assert.deepEqual(JSON.parse(answer.content[0]!.text).unread_messages, []);
    else assert.ok(answer.isError || answer.content[0]!.text === '[]');
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /org_members.*is_active/s);
    assert.doesNotMatch(queries[0]!, /space_members|wiki_pages|projects/);
  });
}

test('DM labels use the live roster in room, filtered list, resolver, message, search and digest queries', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (q.text.includes('from "users"')) return {rows: [['Writer']]};
    return {rows: []};
  });
  const reader = {...ctx, scopes: ['read:messages']};
  for (const [label, call, count] of [
    ['list', () => humanSpaceList({query: 'Former'}, reader), 1],
    ['detail', () => humanSpaceGet({space_id: 'room'}, reader), 1],
    ['resolver', () => humanResolveSpace({query: 'Writer'}, reader), 1],
    ['named target', () => humanMessagesRecent({space_name: 'Writer'}, reader), 1],
    ['recent', () => humanMessagesRecent({}, reader), 1],
    ['search', () => humanMessagesSearch({query: 'sent'}, reader), 1],
    ['combined', () => humanSearch({query: 'sent'}, reader), 1],
    ['digest', () => humanAttentionDigest({include_recent: false}, reader), 2],
  ] as const) {
    queries.length = 0;
    await call();
    const projections = queries.filter(q => /(?:FROM|JOIN) spaces s\b/.test(q));
    assert.equal(projections.length, count, label);
    for (const sql of projections) {
      if (label === 'list') assert.equal(sql.match(/JOIN org_members target/g)?.length, 1);
      assert.match(sql, /'dm'.*'group_dm'.*org_members target.*target.is_active.*agent_employees/s, label);
      assert.doesNotMatch(sql, /lower\(s.name\)|ORDER BY .*s\.name ASC|s\.name AS space_name/i);
    }
  }
});

test('inactive message-only digest skips every data and recommendation query', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  const result = await humanAttentionDigest({include_recent: true}, {...ctx, scopes: ['read:messages']});
  assert.equal(result.isError, false);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!, /live_reader\.is_active/);
  const digest = JSON.parse(result.content[0]!.text);
  assert.deepEqual(digest.workspace, {});
  for (const key of ['unread_messages','mentions','pending_approvals','recommended_next_actions']) assert.deepEqual(digest[key], []);
  assert.ok(!('recent_messages' in digest));
});

test('directory and workspace teammates require live employees with the system account exception', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}, values: unknown[]) => {
    if (q.text.includes('from "orgs" inner join "org_members"')) return {rows: [['org','Name','writer','Me',null,'member']]};
    if (q.text.includes('FROM org_members om') || q.text.includes('from "org_members" inner join "users"')) {
      queries.push(q.text);
      assert.ok(values.includes('deft-agent@system.local'));
    }
    return {rows: []};
  });
  await humanMemberList({}, ctx);
  await humanResolveMember({query: 'Peer'}, ctx);
  await humanMemberGet({user_id: 'peer'}, ctx);
  await humanPlatformContext({}, {...ctx, scopes: ['read:workspace']});
  assert.equal(queries.length, 4);
  for (const query of queries) assert.match(query, /agent_employees.*is_active.*is_deleted/s);
});

test('an invisible explicit destination never reveals its archive state', async t => {
  const actor = {...ctx,principal_kind:'human' as const,token_id:'token'};
  const steps: string[] = [];
  t.mock.method(db, 'transaction', async () => assert.fail('No delivery for a hidden room'));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
    assert.doesNotMatch(q.text, /\b(insert|update|delete|merge)\b/i);
    if (q.text.includes('join "mcp_tokens"')) {
      assert.deepEqual(values, [ctx.org_id,ctx.user_id,ctx.role,true,actor.token_id,'human']);
      steps.push('credential');
      return {rows:[[actor.scopes]]};
    }
    if (q.text.includes('from "spaces" left join "space_members"')) {
      assert.ok(values.includes('hidden'));
      steps.push('room');
      return {rows: []};
    }
    assert.match(q.text,/from "org_members".*"is_active"/s);
    steps.push('membership');
    return {rows:[['membership',ctx.role]]};
  });
  const input = {space_id:'hidden',content:'Test'};
  assert.deepEqual(await humanSendMessage(input,ctx), {isError:true,content:[{type:'text',text:'FORBIDDEN: Invalid connection'}]});
  assert.deepEqual(steps.splice(0), ['membership']);
  const hidden = await humanSendMessage(input,actor);
  assert.deepEqual(steps, ['credential','room']);
  assert.equal(hidden.isError, true);
  assert.equal(hidden.content[0]!.text, 'space not found or not visible to user');
});

test('team profiles refresh all linked DM labels in one read, independent of room count', async t => {
  let ids: string[] = [];
  let queries = 0;
  let batches = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries++;
    if (q.text.includes('from "org_members"')) return {rows: [['membership','owner']]};
    if (q.text.includes('from "teams"')) return {rows: [['team','Team','team',null,'functional','org']]};
    if (q.text.includes('from "team_resources"') && q.text.includes('"created_by"')) {
      return {rows: ids.map(id => [id,'org','team','space',id,null,null,null])};
    }
    if (q.text.includes('from "spaces"')) return {rows: ids.map(id => [id,'Former, Writer',null,null,'dm',false,'member',false])};
    if (q.text.includes('FROM spaces s')) {
      batches++;
      assert.match(q.text, /agent_employees.*live_reader\.is_active/s);
      return {rows: ids.map(id => ({id, name: 'Unknown'}))};
    }
    return {rows: []};
  });
  let baseline = 0;
  for (const n of [1,20,50]) {
    ids = Array.from({length:n}, (_,i) => 'room-' + i);
    batches = queries = 0;
    const answer = await humanTeamGet({team_id:'team'}, ctx);
    const profile = JSON.parse(answer.content[0]!.text);
    assert.equal(profile.resources.length, n);
    assert.doesNotMatch(answer.content[0]!.text, /Former/);
    assert.equal(profile.resources[0].metadata.name, 'Unknown');
    assert.equal(batches, 1);
    if (n === 1) baseline = queries;
    assert.equal(queries, baseline);
    console.log({linkedRooms:n, teamQueries:queries, batches});
  }
});

for (const [label, read] of [
  ['messages_recent', humanMessagesRecent],
  ['attention_digest', humanAttentionDigest],
] as const) {
  test(label + ' stops on unresolved filters before reading any unrelated activity', async t => {
    const queries: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      queries.push(q.text);
      if (q.text.includes('from "users"')) return {rows: [['Writer']]};
      if (q.text.includes('from "space_members"')) return {rows: [['retained']]};
      if (q.text.includes('from "spaces"') && !q.text.includes('"is_archived"')) return {rows: [['archived','Archived','private']]};
      if (q.text.includes('FROM messages m') || q.text.includes('JOIN messages m')) {
        return {rows: [{id:'canary', space_id:'other', content:'Writer unrelated'}]};
      }
      return {rows: []};
    });
    const viewer = {...ctx, scopes: ['read:messages']};
    for (const args of [{space_id:'archived'}, {space_id:'archived', space_name:'Other'}, {space_name:'missing'},
      {space_id:'  '}, {space_name:'#'}, {space_name:'  '}]) {
      queries.length = 0;
      const answer = await read(args, viewer);
      assert.equal(answer.isError, true, JSON.stringify(args));
      assert.doesNotMatch(answer.content[0]!.text, /canary|unrelated/);
      assert.ok(!queries.some(q => /(?:FROM|JOIN) messages m|FROM org_members om|agent_actions/.test(q)));
    }
    const all = await read({}, viewer);
    assert.equal(all.isError, false);
    assert.match(all.content[0]!.text, /canary/);
  });
}

test('a recent-message fallback cannot broaden when the room is archived between digest reads', async t => {
  let resolutions = 0;
  let recentQueries = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('from "users"')) return {rows: [['Writer']]};
    if (q.text.includes('from "space_members"')) return {rows: [['retained']]};
    if (q.text.includes('from "spaces"')) return {rows: ++resolutions === 1 ? [['room','Room','private']] : []};
    if (q.text.includes('u.email AS user_email')) recentQueries++;
    return {rows: []};
  });
  const answer = await humanAttentionDigest({space_id:'room', include_recent:true}, {...ctx, scopes:['read:messages']});
  assert.equal(resolutions, 2);
  assert.equal(recentQueries, 0);
  assert.ok(!('recent_messages' in JSON.parse(answer.content[0]!.text)));
});

test('room list limits matching channels before counting members and still ranks live DM labels', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  for (const limit of [1,20,50]) {
    await humanSpaceList({query:'launch', limit}, ctx);
    const query = queries.at(-1)!;
    assert.match(query, /NOT IN \('dm', 'group_dm'\).*lower\(.*name\).*ORDER BY .*is_default DESC.*LIMIT .*JOIN LATERAL/s);
    assert.match(query, /JOIN LATERAL.*target\.is_active.*lower\(roster\.name\).*ORDER BY .*roster\.name ASC.*LIMIT/s);
  }
  assert.equal(queries.length, 3);
});

test('team recent messages refresh labels even when earlier room metadata was restricted', async t => {
  let batches = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
    if (q.text.includes('from "org_members"')) return {rows: [['membership','owner']]};
    if (q.text.includes('from "teams"')) return {rows: [['team','Team','team',null,'functional','org']]};
    if (q.text.includes('from "team_resources"') && q.text.includes('"created_by"')) {
      return {rows: [['link','org','team','space','dm',null,null,null]]};
    }
    if (q.text.includes('from "spaces"')) {
      return {rows: q.text.includes('"topic"') ? [['dm','Former, Writer',null,null,'dm',false,null,false]] : [['dm']]};
    }
    if (q.text.includes('from "messages"')) return {rows: [['sent','dm','Former, Writer','writer','Writer','Hello',new Date()]]};
    if (q.text.includes('FROM spaces s')) {
      batches++;
      return {rows: [{id:'dm',name:'Unknown'}]};
    }
    return {rows: []};
  });
  const answer = await humanTeamContext({team_id:'team'}, ctx);
  const profile = JSON.parse(answer.content[0]!.text);
  assert.equal(profile.resources[0].access, 'restricted');
  assert.equal(profile.work.recent_messages[0].space_name, 'Unknown');
  assert.doesNotMatch(answer.content[0]!.text, /Former/);
  assert.equal(batches, 1);
});

test('recent messages never drop an explicitly requested but unresolved author', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
    queries.push(q.text);
    if (q.text.includes('from "users" left join')) return {rows: [['member','human',false]]};
    if (q.text.includes('from "users"')) return {rows: [['Writer']]};
    return {rows: []};
  });
  for (const args of [{author_user_id:'missing'}, {author_name:'missing'}, {author_name:'  '}, {author_user_id:'  '}]) {
    const answer = await humanMessagesRecent(args, ctx);
    assert.equal(answer.isError, true, JSON.stringify(args));
  }
  assert.ok(!queries.some(q => q.includes('FROM messages m')));
});

for (const label of ['messages_recent', 'attention_digest', 'send_message', 'wiki_upsert'] as const) {
  test(label + ' resolves a name with blank or null ID but never substitutes it for a supplied ID', async t => {
    const viewer = {...ctx, scopes: ['read:messages', 'write:messages', 'write:wiki']};
    const connected = {...viewer,principal_kind:'human' as const,token_id:'token'};
    const chatSteps: string[] = [];
    let lookups = 0;
    const targets: unknown[][] = [];
    t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
      const sql = q.text;
      if (label === 'send_message') {
        assert.doesNotMatch(sql,/\b(insert|update|delete|merge)\b/i);
        if (sql.includes('join "mcp_tokens"')) {
          assert.deepEqual(values,[viewer.org_id,viewer.user_id,viewer.role,true,connected.token_id,'human']);
          chatSteps.push('credential');
          return {rows:[[connected.scopes]]};
        }
        if (sql.includes('SELECT s.id') && sql.includes('FROM spaces s')) {
          chatSteps.push('name');
          lookups++;
          return {rows:[{id:'chosen',name:'Readable',type:'public',description:null}]};
        }
        if (sql.includes('from "spaces" left join "space_members"')) {
          targets.push(values);
          const id = values.find(v => v==='archived' || v==='unknown' || v==='chosen');
          assert.ok(id);
          chatSteps.push(String(id));
          return {rows: id==='unknown' ? [] : [[id==='archived','public',false,id==='archived' ? viewer.user_id : null,null,false]]};
        }
        assert.match(sql,/from "org_members".*"is_active"/s);
        chatSteps.push('membership');
        return {rows:[['membership',viewer.role]]};
      }
      if (sql.includes('from "users"')) return {rows: [['Writer']]};
      if (sql.includes('from "org_members"')) return {rows: [['member','member']]};
      if (sql.includes('SELECT s.id') && sql.includes('FROM spaces s')) {
        lookups++;
        return {rows: [{id:'chosen', name:'Readable', type:'public'}]};
      }
      if (sql.includes('from "space_members"') && sql.includes('"is_archived"') && values.includes('archived')) return {rows:[[true]]};
      if (sql.includes('from "space_members"') && !sql.includes('"is_archived"')) {
        return {rows: values.includes('archived') ? [['retained']] : []};
      }
      if (sql.includes('SELECT 1 FROM spaces s')) return {rows: [{ok:1}]};
      if (sql.includes('from "space_members"') || /(?:FROM|JOIN) messages m/.test(sql)) targets.push(values);
      return {rows: []};
    });
    // Null and wrong-type selectors can arrive over the wire.
    const call = (input: Record<string, unknown>) => {
      if (label === 'messages_recent') return humanMessagesRecent(input, viewer);
      if (label === 'attention_digest') return humanAttentionDigest({...input, include_recent:false}, viewer);
      if (label === 'send_message') return humanSendMessage({...input, content:'Hello'}, connected);
      return humanWikiUpsert({...input, scope:'space', title:'Title', content:'Text'}, viewer);
    };
    for (const space_id of ['archived', 'unknown', 12, false, {}]) {
      const refused = await call({space_id, space_name:'Readable'});
      if (label === 'send_message') {
        assert.equal(refused.content[0]!.text, 'VALIDATION_ERROR: Provide one consistent message destination.');
        assert.deepEqual(chatSteps, []);
      }
      assert.equal(refused.isError, true);
      assert.equal(lookups, 0);
      assert.equal(targets.length, 0);
    }
    if (label === 'send_message') {
      for (const input of [
        {target:{space_id:12, space_name:'Readable'}},
        {space_id:' ', space_name:'Readable', target:{space_id:'unknown'}},
        {space_id:'', target:{space_id:'archived', space_name:'Readable'}},
      ]) {
        const refused = await call(input);
        assert.equal(refused.isError, true);
        assert.equal(refused.content[0]!.text, 'VALIDATION_ERROR: Provide one consistent message destination.');
        assert.deepEqual(chatSteps, []);
        assert.equal(lookups, 0);
        assert.equal(targets.length, 0);
      }
      assert.deepEqual(await humanSendMessage({space_name:'Readable',content:'Hello'},viewer),
        {isError:true,content:[{type:'text',text:'FORBIDDEN: Invalid connection'}]});
      assert.deepEqual(chatSteps.splice(0), ['membership']);
      for (const [space_id,message] of [['archived','This space is archived'],['unknown','space not found or not visible to user']] as const) {
        const refused = await call({space_id});
        assert.equal(refused.isError, true);
        assert.equal(refused.content[0]!.text, message);
        assert.deepEqual(chatSteps.splice(0), ['credential',space_id]);
        assert.equal(lookups, 0);
        assert.equal(targets.length, 1);
        assert.ok(targets[0]!.includes(space_id));
        targets.length = 0;
      }
      const byName = await call({space_name:'#Readable'});
      assert.equal(byName.isError, true);
      assert.equal(byName.content[0]!.text, 'send_message: user is not a member of this space');
      assert.equal(lookups, 1);
      assert.equal(targets.length, 1);
      assert.ok(targets[0]!.includes('chosen'));
      assert.deepEqual(chatSteps.splice(0), ['credential','name','chosen']);
    }
    for (const space_id of ['', '   ', null, undefined]) {
      targets.length = lookups = 0;
      const result = await call({space_id, space_name:'#Readable'});
      assert.equal(lookups, 1, JSON.stringify({space_id}));
      assert.ok(targets.length > 0 && targets.every(values => values.includes('chosen')));
      if (label === 'send_message') {
        assert.deepEqual(chatSteps.splice(0), ['credential','name','chosen']);
        assert.equal(result.isError,true);
        assert.equal(result.content[0]!.text,'send_message: user is not a member of this space');
      }
      // The two writes get as far as the selected room's membership check.
      if (label === 'send_message' || label === 'wiki_upsert') assert.match(result.content[0]!.text, /not a member/i);
      else assert.equal(result.isError, false);
    }
    if (label === 'messages_recent' || label === 'attention_digest') {
      targets.length = 0;
      for (const space_id of ['', '   ', null]) assert.equal((await call({space_id})).isError, true);
      assert.equal(targets.length, 0);
      assert.equal((await call({space_id:undefined, space_name:undefined})).isError, false);
      assert.ok(targets.length > 0);
    }
  });
}

test('a malformed author ID cannot be silently replaced with a matching name', async t => {
  let messageReads = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
    if (q.text.includes('from "users"')) return {rows: [['Writer']]};
    if (q.text.includes('FROM org_members om')) return {rows: [{id:'peer', name:'Peer'}]};
    if (q.text.includes('FROM messages m')) messageReads++;
    return {rows: []};
  });
  for (const author_user_id of [false, 12, {}]) {
    const args: Record<string, unknown> = {author_user_id, author_name:'Peer'};
    assert.equal((await humanMessagesRecent(args, ctx)).isError, true);
  }
  assert.equal(messageReads, 0);
  for (const author_user_id of ['', null]) {
    const args: Record<string, unknown> = {author_user_id, author_name:'Peer'};
    assert.equal((await humanMessagesRecent(args, ctx)).isError, false);
  }
  assert.equal(messageReads, 2);
});

for (const scope of ['read:tasks', 'read:calendar', 'read:workspace']) {
  test('digest requires message access before room resolution with ' + scope, async t => {
    const queries: string[] = [];
    let active = true;
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
      queries.push(q.text);
      if (!active) return {rows: []};
      if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
      if (q.text.includes('from "orgs" inner join "org_members"')) return {rows: [['org','Name','writer','Me',null,'member']]};
      if (q.text.includes('from "users"')) return {rows: [['Me']]};
      if (q.text.includes('FROM spaces s')) return {rows: [{name:'Design One'}, {name:'Design Two'}]};
      return {rows: []};
    });
    const viewer = {...ctx, scopes:[scope]};
    const filters: Record<string, unknown>[] = [
      {space_id:'joined'}, {space_id:'hidden'}, {space_name:'Design'}, {space_id:''}, {space_name:'  '},
      {space_id:null}, {space_name:null}, {space_id:null, space_name:'Design'},
    ];
    for (const filter of filters) {
      queries.length = 0;
      const result = await humanAttentionDigest(filter, viewer);
      assert.equal(result.isError, true);
      assert.equal(result.content[0]!.text, 'Missing MCP scope: read:messages');
      assert.ok(!queries.some(q => /spaces|space_members|messages|agent_actions|tasks|events/.test(q)));
    }
    const unfiltered = await humanAttentionDigest({space_id:undefined, space_name:undefined}, viewer);
    assert.equal(unfiltered.isError, false);
    active = false;
    queries.length = 0;
    const inactive = await humanAttentionDigest({space_id:'joined'}, viewer);
    assert.equal(inactive.isError, false);
    const answer = JSON.parse(inactive.content[0]!.text);
    assert.deepEqual(answer.workspace, {});
    assert.deepEqual(answer.unread_messages, []);
    assert.deepEqual(answer.recommended_next_actions, []);
    assert.equal(queries.length, 1);
  });
}
