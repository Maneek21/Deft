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
  let inside = false;
  const steps: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    inside = true;
    try { return await fn(db); } finally { inside = false; }
  });
  let target = 'other';
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}, values: unknown[]) => {
    if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member','human',false]]};
    if (q.text.includes('FROM org_members om')) return {rows: [{id: target, name: 'Peer'}]};
    if (q.text.includes('FROM org_members sender')) {
      assert.ok(inside);
      assert.match(q.text, /agent_employees.*is_active.*is_deleted.*FOR SHARE/s);
      assert.match(q.text, /pg_advisory_xact_lock\(hashtextextended/);
      locks.push(values.find(v => typeof v === 'string' && v.includes('writer') && v.includes('other')));
      steps.push('pair');
      return {rows: [{sender_name: 'A', recipient_name: 'B'}]};
    }
    if (q.text.includes('FROM spaces s')) {
      assert.ok(inside);
      steps.push('room');
      throw new Error('stop at room lookup');
    }
    return {rows: []};
  });
  for (const [org_id, user_id] of [['org','writer'], ['org','other'], ['second','other']] as const) {
    target = user_id === 'writer' ? 'other' : 'writer';
    await assert.rejects(humanSendMessage({user_id: target, content: 'Hi'}, {...ctx, org_id, user_id}), /FROM spaces s/);
  }
  assert.deepEqual(steps, ['pair','room','pair','room','pair','room']);
  assert.ok(locks[0]);
  assert.equal(locks[0], locks[1]);
  assert.notEqual(locks[1], locks[2]);
});

for (const state of ['private', 'archived', 'archived during preparation']) {
  test('room and thread checks when ' + state, async t => {
    const sealed = state === 'private';
    const archived = state === 'archived';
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
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
    return {rows: []};
  });
  const hidden = await humanSendMessage({space_id: 'hidden', content: 'Test'}, ctx);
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
    let lookups = 0;
    const targets: unknown[][] = [];
    t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
      const sql = q.text;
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
      if (label === 'send_message') return humanSendMessage({...input, content:'Hello'}, viewer);
      return humanWikiUpsert({...input, scope:'space', title:'Title', content:'Text'}, viewer);
    };
    for (const space_id of ['archived', 'unknown', 12, false, {}]) {
      const refused = await call({space_id, space_name:'Readable'});
      if (label === 'send_message' && space_id === 'archived') assert.equal(refused.content[0]!.text, 'This space is archived');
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
        assert.equal((await call(input)).isError, true);
        assert.equal(lookups, 0);
      }
    }
    for (const space_id of ['', '   ', null, undefined]) {
      targets.length = lookups = 0;
      const result = await call({space_id, space_name:'#Readable'});
      assert.equal(lookups, 1, JSON.stringify({space_id}));
      assert.ok(targets.length > 0 && targets.every(values => values.includes('chosen')));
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
