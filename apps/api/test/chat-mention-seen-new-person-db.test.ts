/**
 * Reading a room marks the reader's unread mentions there as seen (src/lib/chat-mention-seen.ts). Whether they may still
 * see each one is asked once per waiting mention, also for a person the table statistics do not know yet, and the answer
 * is every mention they may see and no other.
 *
 * The plan is PostgreSQL's own (EXPLAIN ANALYZE of the statement the code sends) and the test counts how often the rule
 * ran, not how long it took. The rows and their statistics are written in a transaction that is undone.
 *
 *   pnpm --filter @deft/api test test/chat-mention-seen-new-person-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { markChatMentionsSeen } from '../src/lib/chat-mention-seen.js';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const org = randomUUID();
const id = (name: string) => `${org}:${name}`;
const author = id('author'), reader = id('reader'), room = id('room');
const WAITING = 80;
let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('SET jit = off'); // as the API's connections (src/lib/db.ts)
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [org, 'New person']);
  await addPeople([author, reader]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Team','public',$3)", [room, org, author]);
  await q("INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES($1,$2,$3,now() + interval '1 day')", [randomUUID(), room, reader]);
});

after(async () => {
  if (url) {
    await q('DELETE FROM attention_events WHERE org_id=$1', [org]);
    await q('DELETE FROM attention_items WHERE org_id=$1', [org]);
    await q('DELETE FROM native_reference_states WHERE org_id=$1', [org]);
    await q('DELETE FROM messages WHERE org_id=$1', [org]);
    await q('DELETE FROM space_members WHERE space_id=$1', [room]);
    await q('DELETE FROM spaces WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id = ANY($1)', [[author, reader]]);
    await client.end();
  }
  await closeDb();
});

async function addPeople(people: string[]) {
  await q("INSERT INTO users(id,name,email,kind) SELECT p,'Person',p||'@example.test','human' FROM unnest($1::text[]) p", [people]);
  await q("INSERT INTO org_members(id,org_id,user_id,role) SELECT p||':m',$2,p,'member' FROM unnest($1::text[]) p", [people, org]);
}

/** `count` messages in the room that name each of `people`; each person's Inbox item is in `state`. Named `${tag}<n>`. */
async function mentions(tag: string, count: number, people: string[], state: 'open_unseen' | 'open_seen') {
  const values = [org, id(tag), count];
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) SELECT $2||g,$1,$4,$5,'hello' FROM generate_series(1,$3::int) g`, [...values, room, author]);
  await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) SELECT $2||'r'||g,$1,'message',$2||g,'h',
    (SELECT jsonb_agg(jsonb_build_object('resource_type','person','resource_id',p)) FROM unnest($4::text[]) p) FROM generate_series(1,$3::int) g`, [...values, people]);
  await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id,status)
    SELECT $2||'d'||g||p,$1,$2||'r'||g,1,p,$5,'delivered' FROM generate_series(1,$3::int) g, unnest($4::text[]) p`, [...values, people, author]);
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title)
    SELECT $2||'a'||g||p,$1,p,'mention','needs_you',$5,$2||g||p,'native_mention',$2||'d'||g||p,'t' FROM generate_series(1,$3::int) g, unnest($4::text[]) p`, [...values, people, state]);
}

/** The statement, with its values, by which reading the room picks the mentions to mark. */
async function pickingStatement(): Promise<{ text: string; values: unknown[] }> {
  const sent: Array<{ text: string; values: unknown[] }> = [];
  const real = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (this !== client && typeof text === 'string') sent.push({ text, values: args[0]?.values ?? (Array.isArray(args[1]) ? args[1] : []) });
    return (real as (...all: any[]) => any).apply(this, args);
  } as typeof real;
  try { assert.equal(await markChatMentionsSeen({ orgId: org, userId: reader, spaceId: room }), 1); }
  finally { pg.Client.prototype.query = real; }
  const picking = sent.filter(({ text }) => /native_mention_deliveries newer/.test(text) && /LIMIT/.test(text) && /^\s*(SELECT|WITH)/.test(text) && /last_event_at DESC/.test(text));
  assert.equal(picking.length, 1, 'one statement picks the mentions');
  return picking[0]!;
}

type PlanNode = {
  'Node Type': string; 'Parent Relationship'?: string; 'CTE Name'?: string; Alias?: string; 'Actual Loops': number; Plans?: PlanNode[];
};
const steps = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(steps)];
/** For the message only: the most often one of the tables that only the rule reads was looked at. */
const looks = (plan: PlanNode) => Math.max(...steps(plan).filter(({ Alias }) => /^(newer|nm|s)(_\d+)?$/.test(Alias ?? '')).map((step) => step['Actual Loops']));

test('a new person\'s waiting mentions are each checked once, and exactly those they may see are picked', { skip }, async () => {
  await mentions('first', 1, [reader], 'open_unseen');
  const { text, values } = await pickingStatement();
  await q('BEGIN');
  try {
    for (const table of ['attention_events', 'attention_items', 'native_reference_states']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    // A workspace in use, counted by the statistics. Then the new person is mentioned, which nothing has counted yet.
    const others = Array.from({ length: 12 }, (_, n) => id(`other${n}`));
    await addPeople(others);
    await mentions('old', 600, others.slice(0, 6), 'open_seen');
    for (const table of ['messages', 'spaces', 'space_members', 'org_members', 'users', 'native_reference_states', 'native_mention_deliveries', 'attention_items']) await q(`ANALYZE ${table}`);
    await mentions('new', WAITING, [reader], 'open_unseen');
    // Three they are not shown: the message is deleted, its mentions are taken back, or it names them no longer.
    await q('UPDATE messages SET is_deleted = true WHERE id=$1', [id('new1')]);
    await q('UPDATE native_reference_states SET is_deleted = true WHERE id=$1', [id('newr2')]);
    await q("UPDATE native_reference_states SET current_refs = '[]' WHERE id=$1", [id('newr3')]);
    const picked = (await q(text, values)).rows.map((row) => row.id as string).sort();
    assert.deepEqual(picked, Array.from({ length: WAITING - 3 }, (_, n) => `${id('new')}a${n + 4}${reader}`).sort());
    const plan = (await q(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${text}`, values)).rows[0]['QUERY PLAN'][0].Plan as PlanNode;
    // The rule hangs on the mentions found as a check of each, and ran once for each: all but the deleted message's.
    const found = steps(plan).find((step) => step['Node Type'] === 'CTE Scan' && step['CTE Name'] === 'waiting');
    assert.ok(found, `the rule is asked of the mentions found, not joined to them (its tables were looked at ${looks(plan)} times for ${WAITING} mentions)`);
    const checks = (found.Plans ?? []).filter((step) => step['Parent Relationship'] === 'SubPlan');
    assert.deepEqual(checks.map((step) => step['Actual Loops']), [WAITING - 1]);
  } finally { await q('ROLLBACK'); }
});
