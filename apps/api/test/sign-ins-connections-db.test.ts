/**
 * What is connected without a browser (a personal AI connection, a person's
 * own Claude, a shared agent, an API key) and "Sign out everywhere else":
 * it works on, and none of it may read or end where a person is signed in.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { issueEmployeeToken, issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { personalAgentRoutes } from '../src/routes/personal-agents.js';
import { signInRoutes } from '../src/routes/sign-ins.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const PATH = '/api/auth/sign-ins';
const app = new Hono();
app.route(PATH, signInRoutes);
app.route('/mcp', mcpServerV1Routes);
app.route('/channel', agentChannelRoutes);
app.route('/keys', mcpServerRoutes);
app.use('/personal/*', authMiddleware);
app.route('/personal', personalAgentRoutes);

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
before(async () => {
  if (skip) return;
  ws = await createAgentAccessWorkspace('Connections');
  owner = await ws.person('Olga Owner', 'owner');
});
after(async () => {
  if (skip) return;
  const made = (await ws.run(sql`SELECT user_id FROM agent_employees WHERE org_id = ${ws.orgId}`)).rows as Array<{ user_id: string }>;
  await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await ws.drop();
  for (const { user_id } of made) await ws.run(sql`DELETE FROM users WHERE id = ${user_id}`);
  await closeDb();
});

const call = (method: string, path: string, key: string, body?: unknown) => app.request(path, {
  method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const signIn = async () => (await createWebSession({ id: owner, email: `${owner}@test.invalid`, org_id: ws.orgId })).accessToken;

test('a personal AI connection, agents and an API key work on after "everywhere else", and none of them reaches the sign-ins', { skip }, async () => {
  const here = await signIn(), other = await signIn();
  const personal = await issuePersonalMcpToken({ orgId: ws.orgId, userId: owner, roleAtConsent: 'owner', name: 'Own connection', scopes: ['read:workspace'], createdBy: owner });
  const made = await call('POST', '/personal', here, { program: 'claude' });
  assert.equal(made.status, 201);
  const own = (await made.json()).keys as { mcp: string; channel: string };
  const shared = await issueEmployeeToken(ws.orgId, (await ws.agent('Forge', owner)).id);
  const apiKey = `deft_${randomUUID().replaceAll('-', '')}`;
  await ws.run(sql`INSERT INTO api_keys (id, org_id, created_by, name, permissions, key_hash, key_prefix)
    VALUES (${randomUUID()}, ${ws.orgId}, ${owner}, 'Made-up key', ARRAY['read'], ${await bcrypt.hash(apiKey, 4)}, ${apiKey.slice(0, 12)})`);

  const work = async () => {
    for (const [name, key] of Object.entries({ personal: personal.raw, own: own.mcp, shared })) {
      const res = await call('POST', '/mcp', key, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      assert.equal(res.status, 200, name);
      assert.ok((await res.json()).result.tools.length > 0, name);
    }
    // 400: the key is accepted, the empty request is not.
    assert.equal((await call('GET', '/channel/connect', own.channel)).status, 400);
    const tools = await call('GET', '/keys/tools', apiKey);
    assert.equal(tools.status, 200);
    assert.ok((await tools.json()).tools.length > 0);
  };
  await work();

  for (const [name, key] of Object.entries({ personal: personal.raw, own: own.mcp, channel: own.channel, shared, apiKey })) {
    for (const [method, path, body] of [['GET', PATH, undefined], ['DELETE', `${PATH}/${'0'.repeat(64)}`, undefined], ['POST', `${PATH}/end-others`, {}]] as const) {
      assert.equal((await call(method, path, key, body)).status, 401, `${name} ${method}`);
    }
  }
  assert.equal((await call('GET', PATH, other)).status, 200, 'nothing was ended by them');

  const res = await call('POST', `${PATH}/end-others`, here, { this_browser_push: null });
  assert.deepEqual([res.status, await res.json()], [200, { ended: 1 }]);
  assert.equal((await call('GET', PATH, other)).status, 401);
  await work();
});
