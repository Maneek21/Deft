/**
 * Which linked rooms get the line about a task's status is asked for all rooms at once, with the answer each room gives alone.
 *
 * Run: pnpm --filter @deft/api test test/task-status-line-many-rooms-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql, type SQL } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import * as audience from '../src/lib/defty-audience.js';
import { roomsWhereAllSeeTask } from '../src/lib/task-status-effects.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let ws: Workspace, other: Workspace;
let rooms: Record<string, string>;
let tasks: Record<string, string>;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Many rooms');
  other = await createAgentAccessWorkspace('Another');
  const olive = await ws.person('Olive', 'owner');
  const [mo, left, locked] = [await ws.person('Mo'), await ws.person('Left'), await ws.person('Locked')];
  const [gus, gil] = [await ws.person('Gus', 'guest'), await ws.person('Gil', 'guest')];
  const [free, held, off] = [await ws.agent('Free', olive), await ws.agent('Held', olive), await ws.agent('Off', olive)];
  const stranger = await other.person('Stranger', 'owner');
  tasks = {
    open: await ws.task(olive),
    restricted: await ws.task(olive, { visibleTo: [] }),
    'restricted, names Mo and Gus': await ws.task(olive, { visibleTo: [mo, gus] }),
    'restricted, names all but Gil': await ws.task(olive, { visibleTo: [mo, gus, locked, free.userId, held.userId], assigneeId: mo }),
    gone: await ws.task(olive),
    'of another workspace': await other.task(stranger),
  };
  await ws.run(sql`UPDATE tasks SET is_deleted = true WHERE id = ${tasks.gone}`);
  await ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY['another'] WHERE id = ${held.id}`);
  await ws.run(sql`UPDATE agent_employees SET is_active = false WHERE id = ${off.id}`);
  rooms = {
    public: await ws.room('public', [olive]),
    'public with a guest': await ws.room('public', [olive, gil]),
    'public with a limited agent': await ws.room('public', [olive, held.userId]),
    private: await ws.room('private', [olive, mo]),
    'private with the named guest': await ws.room('private', [olive, gus]),
    'private with a guest': await ws.room('private', [olive, mo, gil]),
    'private with an agent': await ws.room('private', [olive, free.userId]),
    'private with a limited agent': await ws.room('private', [olive, held.userId]),
    'private with an agent that is off': await ws.room('private', [olive, off.userId]),
    'private with somebody who left': await ws.room('private', [olive, left]),
    'private with a locked account': await ws.room('private', [olive, locked]),
    'only somebody who left': await ws.room('private', [left]),
    'archived public': await ws.room('public', [olive, mo]),
    'archived private': await ws.room('private', [olive, gil]),
    'direct talk': await ws.room('dm', [olive, mo]),
    'direct talk with a guest': await ws.room('dm', [olive, gil]),
    empty: await ws.room('private', []),
    'of another workspace': await other.room('public', [stranger]),
    unknown: randomUUID(),
  };
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${left}`);
  await ws.run(sql`INSERT INTO user_two_step (user_id, failed_attempts, locked_until) VALUES (${locked}, 99, now() + interval '1 hour')`);
  for (const name of ['archived public', 'archived private']) await ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${rooms[name]}`);
  // Gil and Gus are guests of the project by a room linked to it.
  for (const name of ['private with a guest', 'private with the named guest']) {
    await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${ws.projectId}, ${rooms[name]})`);
  }
});
after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${ws.projectId}`);
    await ws.run(sql`DELETE FROM user_two_step WHERE user_id IN (SELECT user_id FROM org_members WHERE org_id = ${ws.orgId})`);
    await other.drop();
    await ws.drop();
  }
  await closeDb();
});

const named = (ids: Set<string>) => Object.keys(rooms).filter((name) => ids.has(rooms[name]!));

/** The rooms where every reader can open the task. */
const expected: Record<string, string[]> = {
  open: [
    'public', 'public with a guest', 'public with a limited agent', 'private', 'private with the named guest', 'private with a guest',
    'private with an agent', 'private with an agent that is off', 'private with somebody who left', 'private with a locked account',
    'archived public', 'archived private', 'direct talk', 'direct talk with a guest',
  ],
  restricted: ['private with an agent that is off', 'private with somebody who left'],
  'restricted, names Mo and Gus': [
    'private', 'private with the named guest', 'private with an agent that is off', 'private with somebody who left', 'archived public', 'direct talk',
  ],
  'restricted, names all but Gil': [
    'public', 'public with a limited agent', 'private', 'private with the named guest', 'private with an agent',
    'private with an agent that is off', 'private with somebody who left', 'private with a locked account', 'archived public', 'direct talk',
  ],
  gone: [],
  'of another workspace': [],
};

test('all rooms together answer as each room alone', options, async () => {
  const ids = Object.values(rooms);
  for (const [name, task] of Object.entries(tasks)) {
    const alone = new Set<string>();
    for (const id of ids) for (const one of await roomsWhereAllSeeTask(db, ws.orgId, task, [id])) alone.add(one);
    assert.deepEqual(named(alone), expected[name], `${name}, one by one`);
    assert.deepEqual(named(await roomsWhereAllSeeTask(db, ws.orgId, task, ids)), expected[name], `${name}, together`);
    assert.deepEqual(named(await roomsWhereAllSeeTask(db, ws.orgId, task, [...ids, ...ids].reverse())), expected[name], `${name}, twice and in another order`);
  }
});

test('the readers of several rooms are those of each', options, async () => {
  const ids = Object.values(rooms);
  const alone = [];
  for (const id of ids) alone.push(await audience.deftyConversationAudience(ws.orgId, id, ''));
  assert.deepEqual(await audience.deftyConversationAudiences(ws.orgId, ids, ''), alone);
});

test('the number of queries does not grow with the rooms', options, async () => {
  const ids = Object.values(rooms);
  for (const some of [ids.slice(0, 1), ids]) {
    let queries = 0;
    const counted = { execute: (query: SQL) => { queries += 1; return db.execute(query); } } as unknown as Pick<typeof db, 'execute'>;
    await roomsWhereAllSeeTask(counted, ws.orgId, tasks.open!, some);
    assert.equal(queries, 2);
  }
});
