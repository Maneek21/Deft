/** An answer whose card could not be saved is not given: the message in its place keeps nothing of it. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb } from '../src/lib/db.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl(), concurrency: false };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let mia: string, noor: string, gus: string, defty: string, room: string;

beforeEach(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Card not saved');
  [mia, noor, gus] = [await ws.person('Mia'), await ws.person('Noor'), await ws.person('Gus', 'guest')];
  const found = await ws.run(sql`SELECT id FROM users WHERE email = ${DEFTY_EMAIL}`);
  defty = (found.rows[0]?.id as string | undefined) ?? randomUUID();
  if (!found.rows[0]) await ws.run(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${defty}, ${DEFTY_EMAIL}, 'Defty', 'agent', true, true)`);
  await ws.run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ws.orgId}, ${defty}, 'member', true)`);
  room = await ws.room('private', [mia, noor, defty]);
  await ws.run(sql.raw(`CREATE OR REPLACE FUNCTION no_card_here() RETURNS trigger AS $$
    BEGIN IF NEW.org_id = '${ws.orgId}' THEN RAISE EXCEPTION 'no card'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`));
  await ws.run(sql`CREATE TRIGGER no_card_here BEFORE INSERT ON agent_actions FOR EACH ROW EXECUTE FUNCTION no_card_here()`);
});
afterEach(async () => {
  if (options.skip) return;
  await ws.run(sql`DROP TRIGGER IF EXISTS no_card_here ON agent_actions`);
  await ws.run(sql`DROP FUNCTION IF EXISTS no_card_here()`);
  await ws.drop();
});
after(closeDb);

const ANSWER = 'The Birch budget is 4,200.';
const FAILED = 'I drafted the action, but I could not create the approval card. Please try again or create it manually.';

for (const [name, meanwhile, says] of [
  ['nothing changes', async () => undefined, [FAILED]],
  ['somebody joins', () => ws.join(room, gus), [FAILED]],
  ['the asker leaves', () => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${mia}`), []],
] as Array<[string, () => Promise<unknown>, string[]]>) test(`nothing of the answer is kept when its card could not be saved and ${name}`, options, async () => {
  const content = '@Defty remind me on 1 January 2030 at 9am to send the plan';
  const messageId = await ws.say(room, mia, content);
  const job = { id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: ws.orgId, spaceId: room, messageId, userId: mia, content, parentId: null } } as any;
  const reply = () => handleAgentReply(job, { io: null, runQuery: async () => {
    await meanwhile();
    return { text: ANSWER, assistantBlocks: [{ type: 'text', text: ANSWER }], executedActions: [], citations: [{ n: 1, title: ANSWER }],
      pendingActions: [{ action: 'create_reminder', params: { content: 'Send the plan', remind_at: '2030-01-01T09:00:00Z' }, approval_tier: 'quick' }],
      model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false } as any;
  } });
  // The queue tries again after an error.
  await reply().catch(() => reply());
  const { rows } = await ws.run(sql`SELECT content, metadata FROM messages WHERE org_id = ${ws.orgId} AND user_id = ${defty}`);
  assert.deepEqual(rows.map((row) => row.content), says);
  assert.ok(!JSON.stringify(rows).includes('4,200'), JSON.stringify(rows));
  if (says.length) assert.deepEqual(rows[0]!.metadata, { is_agent_reply: true, reply_to_message_id: messageId, model: 'test-model', tokens_in: 1, tokens_out: 1, pending_actions_error: 'APPROVAL_CARD_NOT_CREATED' });
});
