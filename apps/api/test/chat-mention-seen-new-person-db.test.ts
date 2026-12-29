/**
 * Reading a room marks the reader's unread mentions there as seen (src/lib/chat-mention-seen.ts), and an agent reads its
 * own list of mentions (listNativeMentionAttention). Whether the reader may still see a mention is asked once per mention
 * found, also for a reader the table statistics do not know yet, and the answer is every mention they may see and no other.
 *
 * The plan is PostgreSQL's own (EXPLAIN ANALYZE of the statement the code sends) and the tests count how often the rule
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
import { listNativeMentionAttention } from '../src/lib/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const org = randomUUID();
const id = (name: string) => `${org}:${name}`;
const author = id('author'), reader = id('reader'), agent = id('agent'), room = id('room');
const WAITING = 80;
let client: pg.Client;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('SET jit = off'); // as the API's connections (src/lib/db.ts)
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [org, 'New person']);
  await addPeople([author, reader, agent]);
  await q("UPDATE users SET kind = 'agent' WHERE id=$1", [agent]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,created_by)
    VALUES($1,$2,$3,'Agent',$1,(enum_range(NULL::agent_employee_role))[1],'',$4)`, [id('employee'), org, agent, author]);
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
    await q('DELETE FROM agent_employees WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id = ANY($1)', [[author, reader, agent]]);
    await client.end();
  }
  await closeDb();
});

async function addPeople(people: string[]) {
  await q("INSERT INTO users(id,name,email,kind) SELECT p,'Person',p||'@example.test','human' FROM unnest($1::text[]) p", [people]);
  await q("INSERT INTO org_members(id,org_id,user_id,role) SELECT p||':m',$2,p,'member' FROM unnest($1::text[]) p", [people, org]);
}

/** `count` messages in the room that name each of `people`; each person's Inbox item is in `state`. Named `${tag}<n>`, the last the newest. */
async function mentions(tag: string, count: number, people: string[], state: 'open_unseen' | 'open_seen') {
  const values = [org, id(tag), count];
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) SELECT $2||g,$1,$4,$5,'hello' FROM generate_series(1,$3::int) g`, [...values, room, author]);
  await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) SELECT $2||'r'||g,$1,'message',$2||g,'h',
    (SELECT jsonb_agg(jsonb_build_object('resource_type','person','resource_id',p)) FROM unnest($4::text[]) p) FROM generate_series(1,$3::int) g`, [...values, people]);
  await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id,status)
    SELECT $2||'d'||g||p,$1,$2||'r'||g,1,p,$5,'delivered' FROM generate_series(1,$3::int) g, unnest($4::text[]) p`, [...values, people, author]);
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,state,dedupe_key,source_type,source_id,title,last_event_at)
    SELECT $2||'a'||g||p,$1,p,'mention','needs_you',$5,$2||g||p,'native_mention',$2||'d'||g||p,'t',now() + g * interval '1 second' FROM generate_series(1,$3::int) g, unnest($4::text[]) p`, [...values, people, state]);
}

/** The one statement with its values, of those `run` sends, that asks the rule and matches `newest`. */
async function statementOf(run: () => Promise<unknown>, newest: RegExp): Promise<{ text: string; values: unknown[] }> {
  const sent: Array<{ text: string; values: unknown[] }> = [];
  const real = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (this !== client && typeof text === 'string') sent.push({ text, values: args[0]?.values ?? (Array.isArray(args[1]) ? args[1] : []) });
    return (real as (...all: any[]) => any).apply(this, args);
  } as typeof real;
  try { await run(); }
  finally { pg.Client.prototype.query = real; }
  const asking = sent.filter(({ text }) => /^\s*(select|with)/i.test(text) && /native_mention_deliveries newer/.test(text) && newest.test(text));
  assert.equal(asking.length, 1, 'one statement picks the mentions');
  return asking[0]!;
}

type PlanNode = { 'Parent Relationship'?: string; Alias?: string; 'Actual Loops': number; Plans?: PlanNode[] };
const steps = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(steps)];
const reads = (node: PlanNode, alias: string) => steps(node).some(({ Alias }) => new RegExp(`^${alias}(_\\d+)?$`).test(Alias ?? ''));

/** What `statement` picks, in its order, for a reader mentioned `WAITING` times since the last count, and how often the rule ran. */
async function askedForNewReader(statement: { text: string; values: unknown[] }, person: string) {
  await q('BEGIN');
  try {
    for (const table of ['attention_events', 'attention_items', 'native_reference_states']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    // A workspace in use, counted by the statistics. Then the new reader is mentioned, which nothing has counted yet.
    const others = Array.from({ length: 12 }, (_, n) => id(`other${n}`));
    await addPeople(others);
    await mentions('old', 600, others.slice(0, 6), 'open_seen');
    for (const table of ['messages', 'spaces', 'space_members', 'org_members', 'users', 'native_reference_states', 'native_mention_deliveries', 'attention_items']) await q(`ANALYZE ${table}`);
    await mentions('new', WAITING, [person], 'open_unseen');
    // The newest three they are not shown: it names them no longer, its mentions are taken back, or the message is deleted.
    await q("UPDATE native_reference_states SET current_refs = '[]' WHERE id=$1", [id('newr78')]);
    await q('UPDATE native_reference_states SET is_deleted = true WHERE id=$1', [id('newr79')]);
    await q('UPDATE messages SET is_deleted = true WHERE id=$1', [id('new80')]);
    const picked = (await q(statement.text, statement.values)).rows.map((row) => row.id as string);
    const plan = (await q(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.text}`, statement.values)).rows[0]['QUERY PLAN'][0].Plan as PlanNode;
    // The rule is a check of each mention found: a subplan that reads the mention's text and looks for a newer notice.
    const rule = steps(plan).filter((step) => step['Parent Relationship'] === 'SubPlan' && reads(step, 'nr') && reads(step, 'newer'));
    const looks = Math.max(...steps(plan).filter((step) => /^(newer|nm|nr)(_\d+)?$/.test(step.Alias ?? '')).map((step) => step['Actual Loops']));
    assert.equal(rule.length, 1, `the rule is asked of the mentions found, not joined to them (its tables were looked at ${looks} times for ${WAITING} mentions)`);
    return { picked, ran: rule[0]!['Actual Loops'] };
  } finally { await q('ROLLBACK'); }
}
/** The mentions a new reader may see, newest first. */
const shown = (person: string) => Array.from({ length: WAITING - 3 }, (_, n) => `${id('new')}a${WAITING - 3 - n}${person}`);

test('a new person\'s waiting mentions are each checked once, and exactly those they may see are picked', { skip }, async () => {
  await mentions('first', 1, [reader], 'open_unseen');
  const statement = await statementOf(async () => assert.equal(await markChatMentionsSeen({ orgId: org, userId: reader, spaceId: room }), 1), /last_event_at DESC\s+LIMIT/);
  // All but the deleted message's, which is not among the mentions found.
  assert.deepEqual(await askedForNewReader(statement, reader), { picked: shown(reader), ran: WAITING - 1 });
});

test('a new agent\'s own list checks each mention once, and holds the newest 50 it may see', { skip }, async () => {
  const statement = await statementOf(async () => assert.deepEqual(await listNativeMentionAttention({ orgId: org, userId: agent, employeeId: id('employee') }), []), /"last_event_at" desc limit/);
  assert.deepEqual(await askedForNewReader(statement, agent), { picked: shown(agent).slice(0, 50), ran: WAITING });
});
