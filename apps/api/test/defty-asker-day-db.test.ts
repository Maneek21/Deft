/**
 * Defty is told the date and the time zone where the asker is, the same its
 * tools use: the person's own zone, else the workspace's. Pago Pago (UTC-11)
 * and Kiritimati (UTC+14) are on different dates at every moment.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/defty-asker-day-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import pg from 'pg';

const systems: string[] = [];
const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async (request: { system: unknown }) => {
    systems.push(JSON.stringify(request.system));
    return { content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  },
} });
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
} });
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { calendarDayInZone } = await import('../src/lib/task-dates.js');
const { closeDb } = await import('../src/lib/db.js');

const WEST = 'Pacific/Pago_Pago';
const EAST = 'Pacific/Kiritimati';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), west = randomUUID(), unset = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug,timezone) VALUES($1,$1,$1,$2)', [org, EAST]);
  for (const [id, tz] of [[west, WEST], [unset, 'UTC']] as const) {
    await c.query(`INSERT INTO users(id,email,name,timezone) VALUES($1,$1||'@asker-day.test',$1,$2)`, [id, tz]);
    await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, id]);
  }
});

after(async () => {
  await c.query('DELETE FROM org_members WHERE org_id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[west, unset]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

for (const [who, userId, zone] of [['the asker\'s own zone', west, WEST], ['the workspace\'s zone for an asker without one', unset, EAST]] as const) {
  for (const toolPolicy of ['default', 'none'] as const) {
    test(`Defty is told the date in ${who} (tools: ${toolPolicy})`, async () => {
      systems.length = 0;
      await runAgentQuery({
        orgId: org, orgName: 'Asker day', userId, mode: 'chat_mention', content: 'Hello there', maxIterations: 1, skipVerification: true,
        ...(toolPolicy === 'none' ? { toolPolicy } : {}),
      });
      assert.ok(systems.length > 0);
      assert.ok(systems[0]!.includes(`Current date: ${calendarDayInZone(zone)}`), systems[0]!.match(/Current date: \S{10}/)?.[0]);
      assert.ok(systems[0]!.includes(`timezone: ${zone}`));
    });
  }
}
