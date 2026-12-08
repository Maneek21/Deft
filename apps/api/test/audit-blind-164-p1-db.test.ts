/** Blind release-164 P1 contract tests; fixtures follow production audit writers,
 * not the implementation's visibility helpers. Run this file alone against a
 * disposable DEFT_TEST_DATABASE_URL through src/scripts/run-api-tests.ts. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID(), foreignOrg = randomUUID();
const people = { owner: randomUUID(), admin: randomUUID(), author: randomUUID() };
const room = { public: randomUUID(), private: randomUUID(), foreign: randomUUID() };
const project = randomUUID();
let client: pg.Client | undefined;
let routes: Hono;
let cleanup = false;
const query = (sql: string, values: unknown[] = []) => client!.query(sql, values);

type Snapshot = Record<string, unknown>;
type Entry = {
  id: string; entity_type: string; entity_id: string; action: string;
  actor_type: string; actor_id: string; created_at: string;
  before_state: Snapshot | null; after_state: Snapshot | null;
  metadata: Snapshot | null; content_omitted?: boolean;
};
type Fixture = { name: string; type: string; entity: string; readable: boolean; entry?: Entry };
const fixtures: Fixture[] = [];
const tasks: Record<string, string> = {};
const markers = (name: string) => ({
  before: `BLIND164:${name}:before`, after: `BLIND164:${name}:after`, metadata: `BLIND164:${name}:metadata`,
});

// These are the native entity types emitted by agent-actions.ts,
// document-send.ts, wiki-proposal-target.ts and routes/agent.ts.
const nativeTypes = ['message', 'note', 'wiki_page', 'knowledge', 'decision', 'canvas', 'task', 'reminder'] as const;
const variants = ['hidden', 'readable', 'hidden-deleted', 'readable-deleted', 'foreign'] as const;
for (const type of nativeTypes) {
  for (const variant of variants) {
    // Canvases and reminders do not have soft-delete columns.
    if (variant.endsWith('-deleted') && (type === 'canvas' || type === 'reminder')) continue;
    // A deleted message is unreadable to everyone (loadMessagesForReader, the
    // rule every message route uses), so its audit text stays omitted even in
    // a room the reader can open. Other deleted entities keep their payloads.
    const readable = variant.startsWith('readable') && !(type === 'message' && variant === 'readable-deleted');
    fixtures.push({ name: `${type}/${variant}`, type, entity: randomUUID(), readable });
  }
}
fixtures.push(
  { name: 'note/space-hidden', type: 'note', entity: randomUUID(), readable: false },
  { name: 'note/space-readable', type: 'note', entity: randomUUID(), readable: true },
  // add_knowledge writes the room name as well as the title. Publishing its
  // page to the org must not publish the private source room's name.
  { name: 'knowledge/org-page-private-room', type: 'knowledge', entity: randomUUID(), readable: false },
);

async function audit(fixture: Fixture, before: Snapshot, after: Snapshot, metadata: Snapshot) {
  const result = await query(`INSERT INTO audit_log
    (id,org_id,actor_type,actor_id,action,entity_type,entity_id,before_state,after_state,metadata)
    VALUES($1,$2,'agent',$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
  [randomUUID(), org, people.author, `blind_${fixture.type}`, fixture.type, fixture.entity,
    JSON.stringify(before), JSON.stringify(after), JSON.stringify(metadata)]);
  fixture.entry = JSON.parse(JSON.stringify(result.rows[0])) as Entry;
}

async function request(role: 'owner' | 'admin', suffix = ''): Promise<Entry[]> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: people[role], org_id: org, email: `${role}@example.test`, role } as any);
    await next();
  });
  app.route('/api/audit', routes);
  const response = await app.request(`/api/audit${suffix}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

function check(actual: Entry | undefined, fixture: Fixture) {
  assert.ok(actual, `audit envelope missing: ${fixture.name}`);
  const expected = fixture.entry!;
  for (const key of ['id', 'entity_type', 'entity_id', 'action', 'actor_type', 'actor_id', 'created_at'] as const) {
    assert.equal(actual[key], expected[key], `${fixture.name}: envelope ${key}`);
  }
  if (fixture.readable) {
    for (const key of ['before_state', 'after_state', 'metadata'] as const) {
      assert.deepEqual(actual[key], expected[key], `${fixture.name}: readable ${key} was stripped`);
    }
    assert.notEqual(actual.content_omitted, true, fixture.name);
  } else {
    // Check the entire envelope too: text must not move to another property.
    assert.equal(JSON.stringify(actual).includes('BLIND164:'), false,
      `${fixture.name}: unauthorized audit content leaked: ${JSON.stringify(actual)}`);
    assert.equal(actual.content_omitted, true, fixture.name);
    if (fixture.type === 'message') {
      // Existing message envelope may retain only these opaque identifiers.
      for (const key of ['before_state', 'after_state'] as const) {
        assert.deepEqual(actual[key], { message_id: fixture.entity, space_id: expected[key]!.space_id });
      }
      assert.deepEqual(actual.metadata, { action_id: expected.metadata!.action_id });
    } else {
      assert.equal(actual.before_state, null, fixture.name);
      assert.equal(actual.after_state, null, fixture.name);
      assert.equal(actual.metadata, null, fixture.name);
    }
  }
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  // A configured but broken database is a failure, never a silent skip.
  await client.connect();
  cleanup = true;
  for (const id of [org, foreignOrg]) {
    await query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, 'Blind audit', `blind-audit-${id}`]);
  }
  for (const [role, id] of Object.entries(people)) {
    await query('INSERT INTO users(id,email,name) VALUES($1,$2,$3)', [id, `${id}@example.test`, role]);
    await query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)',
      [randomUUID(), org, id, role === 'author' ? 'member' : role]);
  }
  for (const [kind, id] of Object.entries(room)) {
    await query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)',
      [id, kind === 'foreign' ? foreignOrg : org, `BLIND164:${kind}:room-name`, kind === 'public' ? 'public' : 'private', people.author]);
    await query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, people.author]);
  }
  await query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)',
    [project, org, 'Blind project', `B${org.slice(0, 7).toUpperCase()}`]);
  await query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$1,$2,$3)',
    [foreignOrg, 'Foreign project', 'FOREIGN']);

  let taskNumber = 0;
  for (const fixture of fixtures) {
    const { name, type, entity, readable } = fixture;
    const foreign = name.endsWith('/foreign');
    const targetOrg = foreign ? foreignOrg : org;
    const targetRoom = foreign ? room.foreign : readable ? room.public : room.private;
    const deleted = name.endsWith('-deleted');
    const mark = markers(name);
    switch (type) {
      case 'message':
        await query('INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted) VALUES($1,$2,$3,$4,$5,$6)',
          [entity, targetOrg, targetRoom, people.author, mark.after, deleted]);
        break;
      case 'note':
        await query(`INSERT INTO notes(id,org_id,user_id,title,content,visibility,is_deleted)
          VALUES($1,$2,$3,$4,$4,$5,$6)`, [entity, targetOrg, people.author, mark.after, readable || foreign ? 'org' : 'private', deleted]);
        if (name.includes('/space-')) {
          await query("UPDATE notes SET visibility='space', visibility_space_id=$1 WHERE id=$2", [targetRoom, entity]);
          // Space notes require actual membership, including public spaces.
          if (readable) {
            for (const viewer of [people.owner, people.admin]) {
              await query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), targetRoom, viewer]);
            }
          }
        }
        break;
      case 'wiki_page': case 'knowledge': case 'decision':
        await query(`INSERT INTO wiki_pages(id,org_id,user_id,title,slug,content,type,scope,space_id,is_deleted)
          VALUES($1,$2,$3,$4,$1,$4,$5,$6,$7,$8)`,
        [entity, targetOrg, people.author, mark.after, type === 'decision' ? 'decision' : 'fact',
          readable || foreign || name === 'knowledge/org-page-private-room' ? 'org' : 'space', targetRoom, deleted]);
        break;
      case 'canvas':
        // Each canvas requires its own space (space_id is unique).
        await query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)',
          [entity, targetOrg, `BLIND164:${name}:room-name`, readable || foreign ? 'public' : 'private', people.author]);
        await query('INSERT INTO canvases(id,org_id,space_id,title,content) VALUES($1,$2,$1,$3,$4)',
          [entity, targetOrg, mark.after, JSON.stringify({ text: mark.after })]);
        break;
      case 'task':
        tasks[name.split('/')[1]!] = entity;
        await query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,metadata,is_deleted)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [entity, targetOrg, foreign ? foreignOrg : project, ++taskNumber,
          mark.after, people.author, JSON.stringify(readable || foreign ? {} : { visibility: 'restricted' }), deleted]);
        break;
      case 'reminder':
        // The owner's reminder is hidden from the admin; explicit grant tests
        // below also check the admin's own reminder.
        await query('INSERT INTO reminders(id,org_id,user_id,message,remind_at) VALUES($1,$2,$3,$4,now())',
          [entity, targetOrg, readable ? people.owner : people.author, mark.after]);
        break;
    }
    const common = { title: mark.before, content: mark.before, message_id: entity, space_id: targetRoom };
    await audit(fixture, common, { ...common, title: mark.after, content: mark.after },
      { action_id: randomUUID(), space_name: `BLIND164:${name}:room-name`, nested: { content: mark.metadata } });
  }

  // Production bulk_update_tasks and create_task/undo shapes: a readable
  // parent must not authorize a hidden child or a mixed-visibility batch.
  for (const [name, type, entity, readable, before, after] of [
    ['mixed-batch', 'task_batch', randomUUID(), false, { task_ids: [tasks.readable, tasks.hidden] }, { task_ids: [tasks.readable], updates: { title: 'BLIND164:mixed-batch' } }],
    ['foreign-batch', 'task_batch', randomUUID(), false, { task_ids: [tasks.readable, tasks.foreign] }, { task_ids: [tasks.readable] }],
    ['readable-batch', 'task_batch', randomUUID(), true, { task_ids: [tasks.readable] }, { task_ids: [tasks['readable-deleted']], updates: { title: 'BLIND164:readable-batch' } }],
    ['hidden-subtask-after', 'task', tasks.readable, false, {}, { subtasks: [{ id: tasks.hidden, title: 'BLIND164:hidden-child' }] }],
    ['hidden-subtask-before', 'task', tasks.readable, false, { subtasks: [{ id: tasks['hidden-deleted'], title: 'BLIND164:undo-child' }] }, {}],
    ['unresolved-subtask', 'task', tasks.readable, false, {}, { subtasks: [{ title: 'BLIND164:unresolved-child' }] }],
    ['readable-subtask', 'task', tasks.readable, true, {}, { subtasks: [{ id: tasks['readable-deleted'], title: 'BLIND164:readable-child' }] }],
    ['unknown-type', 'future_document', randomUUID(), false, {}, { title: 'BLIND164:unknown' }],
    ['missing-row', 'note', randomUUID(), false, {}, { title: 'BLIND164:missing' }],
  ] as Array<[string, string, string, boolean, Snapshot, Snapshot]>) {
    const fixture = { name, type, entity, readable };
    fixtures.push(fixture);
    await audit(fixture, before, after, { nested: { title: `BLIND164:${name}:metadata` } });
  }
  // Other-org audit envelopes must not appear at all, even with exact filters.
  await query(`INSERT INTO audit_log(id,org_id,actor_type,actor_id,action,entity_type,entity_id,after_state)
    VALUES($1,$2,'user',$3,'foreign_audit','note',$1,$4)`,
  [foreignOrg, foreignOrg, people.author, JSON.stringify({ title: 'BLIND164:foreign-audit' })]);
  routes = (await import('../src/routes/audit.js')).auditRoutes;
});

after(async () => {
  try {
    if (cleanup && client) {
      for (const table of ['audit_log', 'reminders', 'canvases', 'wiki_pages', 'notes', 'tasks', 'projects', 'messages']) {
        await query(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[org, foreignOrg]]);
      }
      await query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=ANY($1::text[]))', [[org, foreignOrg]]);
      await query('DELETE FROM spaces WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
      await query('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
      await query('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, foreignOrg]]);
      await query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(people)]);
    }
  } finally {
    await client?.end();
    await closeDb();
  }
});

for (const role of ['owner', 'admin'] as const) {
  for (const name of ['mixed-batch', 'foreign-batch', 'readable-batch', 'hidden-subtask-after',
    'hidden-subtask-before', 'unresolved-subtask', 'readable-subtask', 'unknown-type', 'missing-row']) {
    test(`${role}: ${name} through exact entity filters`, async (t) => {
      if (!url) return t.skip('No safe disposable test database configured');
      const fixture = fixtures.find((item) => item.name === name)!;
      const rows = await request(role, `?entity_type=${fixture.type}&entity_id=${fixture.entity}&limit=200`);
      check(rows.find((row) => row.id === fixture.entry!.id), fixture);
    });
  }

  for (const fixture of fixtures) {
    test(`${role}: ${fixture.name} through exact entity filters`, async (t) => {
      if (!url) return t.skip('No safe disposable test database configured');
      // An owner can read their own reminder; an admin cannot read the owner's.
      const expected = fixture.type === 'reminder' && fixture.readable && role === 'admin'
        ? { ...fixture, readable: false } : fixture;
      const rows = await request(role, `?entity_type=${fixture.type}&entity_id=${fixture.entity}&limit=200`);
      check(rows.find((row) => row.id === fixture.entry!.id), expected);
    });
  }

  test(`${role}: unfiltered log keeps envelopes without leaking hidden payloads`, async (t) => {
    if (!url) return t.skip('No safe disposable test database configured');
    const rows = await request(role, '?limit=200');
    for (const fixture of fixtures) {
      const expected = fixture.type === 'reminder' && fixture.readable && role === 'admin'
        ? { ...fixture, readable: false } : fixture;
      check(rows.find((row) => row.id === fixture.entry!.id), expected);
    }
    assert.equal(rows.some((row) => row.action === 'foreign_audit'), false);
  });

  test(`${role}: exact foreign-org audit filters return no envelope`, async (t) => {
    if (!url) return t.skip('No safe disposable test database configured');
    assert.deepEqual(await request(role, `?entity_type=note&entity_id=${foreignOrg}`), []);
  });

  test(`${role}: joining a private room restores message/wiki/knowledge/decision/canvas payloads`, async (t) => {
    if (!url) return t.skip('No safe disposable test database configured');
    for (const fixture of fixtures.filter((item) => item.name.endsWith('/hidden') && ['message', 'wiki_page', 'knowledge', 'decision', 'canvas'].includes(item.type))) {
      const space = fixture.type === 'canvas' ? fixture.entity : room.private;
      const membership = randomUUID();
      await query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [membership, space, people[role]]);
      try {
        const rows = await request(role, `?entity_type=${fixture.type}&entity_id=${fixture.entity}`);
        check(rows.find((row) => row.id === fixture.entry!.id), { ...fixture, readable: true });
      } finally {
        await query('DELETE FROM space_members WHERE id=$1', [membership]);
      }
    }
  });

  test(`${role}: explicit note/task grants and own reminders preserve payloads`, async (t) => {
    if (!url) return t.skip('No safe disposable test database configured');
    for (const type of ['note', 'task', 'reminder']) {
      const fixture = fixtures.find((item) => item.name === `${type}/hidden`)!;
      const share = randomUUID();
      if (type === 'note') {
        await query('INSERT INTO note_shares(id,note_id,shared_with_user_id) VALUES($1,$2,$3)',
          [share, fixture.entity, people[role]]);
      } else if (type === 'task') {
        await query('UPDATE tasks SET assignee_id=$1 WHERE id=$2', [people[role], fixture.entity]);
      } else {
        await query('UPDATE reminders SET user_id=$1 WHERE id=$2', [people[role], fixture.entity]);
      }
      try {
        const rows = await request(role, `?entity_type=${type}&entity_id=${fixture.entity}&limit=200`);
        check(rows.find((row) => row.id === fixture.entry!.id), { ...fixture, readable: true });
      } finally {
        if (type === 'note') await query('DELETE FROM note_shares WHERE id=$1', [share]);
        else if (type === 'task') await query('UPDATE tasks SET assignee_id=NULL WHERE id=$1', [fixture.entity]);
        else await query('UPDATE reminders SET user_id=$1 WHERE id=$2', [people.author, fixture.entity]);
      }
    }
  });
}
