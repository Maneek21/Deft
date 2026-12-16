/**
 * resolveNativeMentions reads the caller once, then each kind of reference
 * present (people, tasks, documents, wiki pages) in one statement, one after
 * another, and answers in the order asked, duplicates kept. The live preview
 * resolver asks it up to NATIVE_MENTION_LIMIT references per call; a
 * resolver a caller gives is still asked 25 at a time.
 *
 * No database: db.execute and db.select are replaced by a small fake that
 * answers by statement and records what was sent. The same rules against a
 * real database, old code beside new, are in speed-mentions-db.test.ts.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/speed-mentions.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { NATIVE_MENTION_LIMIT, nativeMentionRef, nativeMentionToken, type NativeMentionRef } from '@deft/shared';
import { db } from '../src/lib/db.js';
import { resolveNativeMentions } from '../src/lib/native-mentions.js';
import { MENTION_PREVIEW_REF_LIMIT, mentionPreviewTexts, type MentionLabelResolver } from '../src/lib/mention-preview-text.js';

const dialect = new PgDialect();
const ctx = { orgId: 'org-1', userId: 'reader-1' };

type Actor = {
  role: string; kind: string; employee_id: string | null;
  allowed_space_ids: string[] | null; project_ids: string[] | null; is_defty_system: boolean;
};
type World = {
  actor: Actor | null;
  people: Map<string, { label: string; avatar_url: string | null; kind: string; description: string | null }>;
  tasks: Map<string, { label: string; href: string; project_id: string }>;
  documents: Map<string, { label: string; href: string }>;
  wikis: Map<string, { label: string; href: string; space_id: string | null }>;
  /** Rows the person statement returns twice (a second membership or employee row). */
  doubledPeople: Set<string>;
};
type Statement = { kind: 'actor' | 'person' | 'task' | 'document' | 'wiki' | 'other'; sql: string; params: unknown[] };

const member: Actor = { role: 'member', kind: 'human', employee_id: null, allowed_space_ids: null, project_ids: null, is_defty_system: false };
let world: World;
let statements: Statement[];
let inFlight = 0;
let peak = 0;

function freshWorld(actor: Actor | null = member): World {
  return { actor, people: new Map(), tasks: new Map(), documents: new Map(), wikis: new Map(), doubledPeople: new Set() };
}

const arrayParam = (params: unknown[]) => params.find((value): value is string[] => Array.isArray(value)) ?? [];

function classify(text: string): Statement['kind'] {
  // The wiki page's access rule holds a task branch too: the page's own table decides first.
  if (text.includes('FROM wiki_pages mention_wiki')) return 'wiki';
  if (text.includes('FROM org_members om JOIN users u')) return 'actor';
  if (text.includes('FROM users u JOIN org_members om')) return 'person';
  if (text.includes('FROM tasks t JOIN projects p')) return 'task';
  return 'other';
}

async function holdConnection<T>(work: () => T): Promise<T> {
  inFlight += 1;
  peak = Math.max(peak, inFlight);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    return work();
  } finally {
    inFlight -= 1;
  }
}

beforeEach(() => {
  world = freshWorld();
  statements = [];
  inFlight = 0;
  peak = 0;
  mock.method(db, 'execute', (query: SQL) => holdConnection(() => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    const kind = classify(text);
    statements.push({ kind, sql: text, params });
    const ids = arrayParam(params);
    if (kind === 'actor') return { rows: world.actor ? [world.actor] : [] };
    if (kind === 'person') {
      return { rows: ids.flatMap((id) => {
        const row = world.people.get(id);
        if (!row) return [];
        return world.doubledPeople.has(id) ? [{ id, ...row }, { id, ...row, label: 'shadow' }] : [{ id, ...row }];
      }) };
    }
    if (kind === 'task') return { rows: ids.flatMap((id) => (world.tasks.has(id) ? [{ id, ...world.tasks.get(id)! }] : [])) };
    if (kind === 'wiki') return { rows: ids.flatMap((id) => (world.wikis.has(id) ? [{ id, ...world.wikis.get(id)! }] : [])) };
    throw new Error(`unexpected statement: ${text}`);
  }) as never);
  mock.method(db, 'select', () => {
    let where: SQL | undefined;
    const query = {
      from() { return query; },
      where(condition: SQL) { where = condition; return query; },
      limit() { return query; },
      then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) {
        return holdConnection(() => {
          const { sql: text, params } = dialect.sqlToQuery(where!);
          statements.push({ kind: 'document', sql: text, params });
          return [...world.documents].filter(([id]) => params.includes(id)).map(([id, row]) => ({ id, ...row }));
        }).then(resolve, reject);
      },
    };
    return query as never;
  });
});

afterEach(() => {
  mock.restoreAll();
  delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
});

const person = (label: string, kind = 'human') => ({ label, avatar_url: `https://img.test/${label}.png`, kind, description: `${label} title` });
const task = (label: string, projectId = 'project-a') => ({ label, href: `/tasks?task=${label}`, project_id: projectId });
const wiki = (label: string, spaceId: string | null = null) => ({ label, href: `/knowledge?slug=${label}`, space_id: spaceId });
const kinds = (list: Statement[]) => list.map((statement) => statement.kind);

test('a hundred mixed references: one statement for the caller, then one per kind, one at a time', async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const refs: NativeMentionRef[] = [];
  for (let n = 0; n < 25; n += 1) {
    const ids = { p: `person-${n}`, t: `task-${n}`, d: `doc-${n}`, w: `wiki-${n}` };
    if (n % 3 !== 0) {
      world.people.set(ids.p, person(ids.p));
      world.tasks.set(ids.t, task(ids.t));
      world.documents.set(ids.d, { label: ids.d, href: `/d/${ids.d}` });
      world.wikis.set(ids.w, wiki(ids.w));
    }
    refs.push(nativeMentionRef('person', ids.p), nativeMentionRef('task', ids.t),
      nativeMentionRef('document', ids.d), nativeMentionRef('wiki_page', ids.w));
  }
  assert.equal(refs.length, NATIVE_MENTION_LIMIT);
  const shown = await resolveNativeMentions(ctx, refs);
  assert.deepEqual(kinds(statements), ['actor', 'person', 'task', 'document', 'wiki']);
  assert.equal(peak, 1, 'never more than one statement in flight');
  assert.equal(shown.length, refs.length);
  shown.forEach((item, at) => {
    assert.equal(item.ref, refs[at], 'answers in the order asked, the same ref objects');
    const n = Math.floor(at / 4);
    assert.equal(item.state, n % 3 !== 0 ? 'available' : 'unavailable', `ref ${at}`);
  });
  // Each kind's ids go as one array parameter.
  for (const kind of ['person', 'task', 'wiki'] as const) {
    assert.equal(arrayParam(statements.find((statement) => statement.kind === kind)!.params).length, 25, kind);
  }
});

test('duplicates are looked up once and answered every time, in order', async () => {
  world.people.set('ada', person('Ada'));
  world.tasks.set('t1', task('DEFT-1 · One'));
  const refs = [
    nativeMentionRef('person', 'ada'), nativeMentionRef('task', 't1'), nativeMentionRef('person', 'ada'),
    nativeMentionRef('person', 'gone'), nativeMentionRef('task', 't1'), nativeMentionRef('person', 'ada'),
  ];
  const shown = await resolveNativeMentions(ctx, refs);
  assert.deepEqual(shown.map((item) => [item.ref.resource_id, item.state, item.label]), [
    ['ada', 'available', 'Ada'], ['t1', 'available', 'DEFT-1 · One'], ['ada', 'available', 'Ada'],
    ['gone', 'unavailable', undefined], ['t1', 'available', 'DEFT-1 · One'], ['ada', 'available', 'Ada'],
  ]);
  assert.deepEqual(arrayParam(statements.find((statement) => statement.kind === 'person')!.params), ['ada', 'gone']);
  assert.deepEqual(arrayParam(statements.find((statement) => statement.kind === 'task')!.params), ['t1']);
});

test('one reference of each kind: two statements, and nothing for a kind that is not asked', async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  world.people.set('ada', person('Ada'));
  world.tasks.set('t1', task('T-1'));
  world.documents.set('d1', { label: 'Plan', href: '/d/d1' });
  world.wikis.set('w1', wiki('Handbook'));
  for (const [kind, id, expected] of [['person', 'ada', 'person'], ['task', 't1', 'task'], ['document', 'd1', 'document'], ['wiki_page', 'w1', 'wiki']] as const) {
    statements = [];
    const [shown] = await resolveNativeMentions(ctx, [nativeMentionRef(kind, id)]);
    assert.equal(shown!.state, 'available', kind);
    assert.deepEqual(kinds(statements), ['actor', expected], kind);
  }
});

test('documents stay unavailable with the flag off, and are never read', async () => {
  world.documents.set('d1', { label: 'Plan', href: '/d/d1' });
  const shown = await resolveNativeMentions(ctx, [nativeMentionRef('document', 'd1')]);
  assert.deepEqual(shown, [{ ref: shown[0]!.ref, state: 'unavailable' }]);
  assert.deepEqual(kinds(statements), ['actor']);
});

test('no references: an empty answer and no statement', async () => {
  assert.deepEqual(await resolveNativeMentions(ctx, []), []);
  assert.deepEqual(statements, []);
});

test('more than the limit is refused before any statement', async () => {
  const refs = Array.from({ length: NATIVE_MENTION_LIMIT + 1 }, (_, n) => nativeMentionRef('person', `p-${n}`));
  await assert.rejects(resolveNativeMentions(ctx, refs));
  assert.deepEqual(statements, []);
});

test('the caller gate: every reference unavailable, after one statement', async () => {
  world.people.set('ada', person('Ada'));
  world.tasks.set('t1', task('T-1'));
  const refs = [nativeMentionRef('person', 'ada'), nativeMentionRef('task', 't1')];
  const cases: Array<[string, Actor | null, string | undefined]> = [
    ['no active membership', null, undefined],
    ['a person calling as an employee', member, 'employee-1'],
    ['another employee than the one named', { ...member, kind: 'agent', employee_id: 'employee-2' }, 'employee-1'],
    ['an agent with no active employee', { ...member, kind: 'agent', employee_id: null }, undefined],
  ];
  for (const [label, actor, employeeId] of cases) {
    world.actor = actor;
    statements = [];
    const shown = await resolveNativeMentions({ ...ctx, employeeId }, refs);
    assert.deepEqual(shown, refs.map((ref) => ({ ref, state: 'unavailable' })), label);
    assert.deepEqual(kinds(statements), ['actor'], label);
  }
});

test('an agent keeps its project and chat boundary, read once', async () => {
  world.actor = { role: 'member', kind: 'agent', employee_id: 'employee-1', allowed_space_ids: ['space-a'], project_ids: ['project-a'], is_defty_system: false };
  world.tasks.set('inside', task('IN-1', 'project-a'));
  world.tasks.set('outside', task('OUT-1', 'project-b'));
  world.wikis.set('room-a', wiki('Room A', 'space-a'));
  world.wikis.set('room-b', wiki('Room B', 'space-b'));
  world.wikis.set('everyone', wiki('Everyone', null));
  const refs = ['inside', 'outside'].map((id) => nativeMentionRef('task', id))
    .concat(['room-a', 'room-b', 'everyone'].map((id) => nativeMentionRef('wiki_page', id)));
  const states = async (employeeId?: string) =>
    (await resolveNativeMentions({ ...ctx, employeeId }, refs)).map((item) => `${item.ref.resource_id}:${item.state}`);
  assert.deepEqual(await states('employee-1'),
    ['inside:available', 'outside:unavailable', 'room-a:available', 'room-b:unavailable', 'everyone:available']);
  assert.equal(statements.filter((statement) => statement.kind === 'actor').length, 1, 'the caller is read once');
  // Defty's own employee is not held to project ids, only to chats.
  world.actor = { ...world.actor, is_defty_system: true };
  assert.deepEqual(await states('employee-1'),
    ['inside:available', 'outside:available', 'room-a:available', 'room-b:unavailable', 'everyone:available']);
  // A person (no employee) is not held to either.
  world.actor = { ...member, allowed_space_ids: ['space-a'], project_ids: ['project-a'] };
  assert.deepEqual(await states(), refs.map((ref) => `${ref.resource_id}:available`));
});

test('the people statement is narrowed for a guest only, from the membership role', async () => {
  world.people.set('ada', person('Ada'));
  const guestRule = (role: string, kind = 'human') => {
    world.actor = { ...member, role, kind, employee_id: kind === 'agent' ? 'employee-1' : null };
    statements = [];
    return resolveNativeMentions(ctx, [nativeMentionRef('person', 'ada')])
      .then(() => statements.find((statement) => statement.kind === 'person')!.sql.includes('shared_person'));
  };
  assert.equal(await guestRule('owner'), false);
  assert.equal(await guestRule('admin'), false);
  assert.equal(await guestRule('member'), false);
  assert.equal(await guestRule('guest'), true);
  assert.equal(await guestRule('guest', 'agent'), true, 'an agent made a guest is a guest');
  assert.equal(await guestRule('member', 'agent'), false);
});

test('a person seen twice by the statement is answered once, with the first row', async () => {
  world.people.set('ada', person('Ada'));
  world.doubledPeople.add('ada');
  const shown = await resolveNativeMentions(ctx, [nativeMentionRef('person', 'ada')]);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.label, 'Ada');
});

test('the agent rule for people is a lookup, never a join that could repeat or hide a person', async () => {
  world.people.set('ada', person('Ada'));
  await resolveNativeMentions(ctx, [nativeMentionRef('person', 'ada')]);
  const text = statements.find((statement) => statement.kind === 'person')!.sql;
  assert.ok(!/LEFT JOIN agent_employees/i.test(text));
  assert.match(text, /u\.kind <> 'agent' OR EXISTS \(SELECT 1 FROM agent_employees ae/);
});

test('the wiki statement checks access for its own page, not any page', async () => {
  world.wikis.set('w1', wiki('Handbook'));
  await resolveNativeMentions(ctx, [nativeMentionRef('wiki_page', 'w1')]);
  const text = statements.find((statement) => statement.kind === 'wiki')!.sql;
  // The access rule looks the page up as `w`; it must be tied to the page being read.
  assert.match(text, /FROM wiki_pages w WHERE w\.id = mention_wiki\.id AND w\.org_id = mention_wiki\.org_id/);
  assert.ok(!/FROM wiki_pages w WHERE w\.id = w\.id/.test(text));
});

test('answers have the same fields as before: every field on an available one, ref and state otherwise', async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  world.people.set('ada', person('Ada'));
  world.people.set('bot', { label: 'Bot', avatar_url: null, kind: 'agent', description: null });
  world.tasks.set('t1', task('T-1'));
  world.documents.set('d1', { label: 'Plan', href: '/d/d1' });
  world.wikis.set('w1', wiki('Handbook', 'space-a'));
  const refs = [
    nativeMentionRef('person', 'ada'), nativeMentionRef('person', 'bot'), nativeMentionRef('task', 't1'),
    nativeMentionRef('document', 'd1'), nativeMentionRef('wiki_page', 'w1'), nativeMentionRef('task', 'missing'),
  ];
  const shown = await resolveNativeMentions(ctx, refs);
  assert.deepStrictEqual(shown, [
    { ref: refs[0], state: 'available', label: 'Ada', href: undefined, group: 'People', avatar_url: 'https://img.test/Ada.png', description: 'Ada title' },
    { ref: refs[1], state: 'available', label: 'Bot', href: undefined, group: 'Agents', avatar_url: null, description: null },
    { ref: refs[2], state: 'available', label: 'T-1', href: '/tasks?task=T-1', group: 'Tasks', avatar_url: null, description: null },
    { ref: refs[3], state: 'available', label: 'Plan', href: '/d/d1', group: 'Documents', avatar_url: null, description: null },
    { ref: refs[4], state: 'available', label: 'Handbook', href: '/knowledge?slug=Handbook', group: 'Wikis', avatar_url: null, description: null },
    { ref: refs[5], state: 'unavailable' },
  ]);
});

test('previews: the live resolver is asked a hundred at a time, a given resolver still 25', async () => {
  const ids = Array.from({ length: MENTION_PREVIEW_REF_LIMIT + 5 }, () => randomUUID());
  ids.forEach((id, n) => world.people.set(id, person(`P${n}`)));
  const text = ids.map((id) => nativeMentionToken(nativeMentionRef('person', id))).join(' ');

  const [live] = await mentionPreviewTexts(ctx, [text]);
  assert.deepEqual(kinds(statements), ['actor', 'person', 'actor', 'person'], 'two calls of a hundred');
  assert.equal(peak, 1);
  const named = statements.filter((statement) => statement.kind === 'person').map((statement) => arrayParam(statement.params).length);
  assert.deepEqual(named, [100, 100]);
  assert.ok(live!.startsWith('@P0 @P1 '), live!.slice(0, 40));
  assert.ok(live!.includes(`@P${MENTION_PREVIEW_REF_LIMIT - 1}`), 'the 200th is named');
  assert.ok(!live!.includes(`@P${MENTION_PREVIEW_REF_LIMIT} `), 'past the limit shows the kind');

  const asked: number[] = [];
  const given: MentionLabelResolver = async (reader, refs) => {
    asked.push(refs.length);
    return resolveNativeMentions(reader, refs);
  };
  statements = [];
  const [viaGiven] = await mentionPreviewTexts(ctx, [text], given);
  assert.deepEqual(asked, [25, 25, 25, 25, 25, 25, 25, 25]);
  assert.equal(viaGiven, live, 'same names either way');
});
