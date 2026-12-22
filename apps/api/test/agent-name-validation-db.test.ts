import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, type TestContext } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentEmployees, agentEmployeeSkills, agentEmployeeTemplates, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { normalizeChatMentions } from '../src/lib/defty-wake.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
after(closeDb);

async function workspace(t: TestContext, role: 'owner' | 'admin' = 'owner') {
  const ws = await createAgentAccessWorkspace('Agent names');
  const { orgId } = ws;
  t.after(async () => {
    // Creation, cloning and takeover can add accounts outside the fixture.
    const accounts = await db.select({ id: orgMembers.user_id }).from(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(agentEmployeeTemplates).where(eq(agentEmployeeTemplates.org_id, orgId));
    await db.delete(agentEmployeeSkills).where(inArray(agentEmployeeSkills.agent_employee_id,
      db.select({ id: agentEmployees.id }).from(agentEmployees).where(eq(agentEmployees.org_id, orgId))));
    await ws.drop();
    await db.delete(users).where(and(inArray(users.id, accounts.map(account => account.id)), eq(users.kind, 'agent')));
  });
  const owner = await ws.person('Workspace owner', 'owner');
  await db.update(orgs).set({ agent_name: 'Workspace assistant' }).where(eq(orgs.id, orgId));
  const manager = role === 'owner' ? owner : await ws.person('Workspace admin', 'admin');
  const creator = await ws.person('Builder');
  await ws.person('River North', 'guest');
  const agent = await ws.agent('Helper', creator);
  const other = await ws.agent('Release assistant', owner);
  await db.update(agentEmployees).set({ slug: 'release-bot', heartbeat_overrides: { handle_aliases: ['shipper'] } })
    .where(eq(agentEmployees.id, other.id));
  const app = new Hono();
  app.use('*', async (c, next) => {
    const member = c.req.header('actor') === 'creator';
    c.set('user' as never, { id: member ? creator : manager, org_id: orgId, role: member ? 'member' : role } as never);
    await next();
  });
  app.route('/agents', agentEmployeeRoutes);
  function request(method: string, path: string, body: object, asCreator = false) {
    return app.request('/agents' + path, {
      method, headers: { 'content-type': 'application/json', actor: asCreator ? 'creator' : 'owner' },
      body: JSON.stringify(body),
    });
  }
  const names = () => db.select({ name: agentEmployees.name, account: users.name, slug: agentEmployees.slug })
    .from(agentEmployees).innerJoin(users, eq(users.id, agentEmployees.user_id))
    .where(eq(agentEmployees.org_id, orgId)).orderBy(agentEmployees.id);
  return { ...ws, owner, creator, agent, other, request, names, path: '/' + agent.id };
}

for (const operation of ['PATCH', 'PUT', 'create', 'clone', 'template']) {
  test(`${operation} rejects reserved, blank and colliding agent names before writing either identity`, options, async t => {
    const { request, path, names } = await workspace(t);
    const before = await names();
    const write = (name: string) => {
      if (operation === 'create') return request('POST', '', { role: 'custom', system_prompt: 'Test', name });
      if (operation === 'clone') return request('POST', path + '/clone', { name });
      if (operation === 'template') return request('POST', path + '/save-as-template', { slug: randomUUID(), description: 'Test', name }, true);
      return request(operation, path, { name }, operation === 'PATCH');
    };
    const failures: string[] = [];
    for (const name of ['  dEfTy ', 'DeFt', 'AGENT', 'defty-system', 'defty_system', 'System', 'here', 'all', 'channel',
      '   ', 'a'.repeat(101), 'Def\u200bty', '@Defty', '\u200b']) {
      const response = await write(name);
      if (response.status !== 400) failures.push(`${name}: ${response.status}`);
      else if (name === 'DeFt') assert.match((await response.json()).error, /reserved/i);
    }
    for (const name of [' bUiLder ', 'River North', 'riVer', 'Release Assistant', 'Release-Bot', 'SHIPPER', 'Workspace Assistant']) {
      const response = await write(name);
      if (response.status !== 409) failures.push(`${name}: ${response.status}`);
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(await names(), before);
  });
}

for (const operation of ['PATCH', 'create']) {
  test(operation + ' refuses look-alikes of reserved, personal and agent names without changing either identity', options, async t => {
    const { request, path, names, person } = await workspace(t);
    for (const name of ['Maya', 'Sam', 'Rose Park', 'Nadia Okafor', 'Claude', 'Jos\u00e9', '\u039diko', 'Vera']) await person(name);
    const before = await names();
    const rejected = [
      [400, ['Defty', 'DEFTY', '  D e f t y  ', 'Ｄｅｆｔｙ', '𝐃𝐞𝐟𝐭𝐲', 'Def\u200bty', 'defty-system', 'defty_system',
        '@Defty', 'Defty.', '-Defty', 'deft', 'agent', 'system', 'here', 'all', 'channel', '   ', '\u200b\u200c\u2800',
        'D\u0435fty', 'D\u0435ft\u0443', '\u0410gent', 'D\u00e9fty', 'De\u0301fty', 'D\u0435fty_system']],
      [409, ['Maya', 'Rose Park', 'Rose', 'S\u0430m', '\u039caya', 'R\u0456ver', '\u0421laude', 'M\u00e0ya', 'Maya.', '-Maya',
        'Nadia.', 'Jose', 'Niko', '\u03bdiko', '\u03bdera', 'Workspace-Assistant', 'Release.Assistant', 'Rel\u0435ase-Bot', 'Sh\u0456pper']],
    ] as const;
    const failures: string[] = [];
    for (const [status, inputs] of rejected) {
      for (const name of inputs) {
        const response = operation === 'PATCH'
          ? await request('PATCH', path, { name }, true)
          : await request('POST', '', { name, role: 'custom', system_prompt: 'Test' });
        if (response.status !== status) failures.push(name + ' returned ' + response.status);
      }
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(await names(), before);
  });
}

test('an older agent with a reserved name keeps it on unrelated edits and gets a distinct copy', options, async t => {
  const { request, path, agent, names } = await workspace(t);
  await db.update(agentEmployees).set({ name: 'Defty' }).where(eq(agentEmployees.id, agent.id));
  await db.update(users).set({ name: 'Defty' }).where(eq(users.id, agent.userId));
  const before = await names();
  assert.equal((await request('PATCH', path, { expertise_description: 'Still editable' })).status, 200);
  assert.deepEqual(await names(), before);
  const copy = await request('POST', path + '/clone', {});
  assert.equal(copy.status, 201);
  assert.equal((await copy.json()).employee.name, 'Defty (copy)');
});

test('a distinct name keeps its spelling on both the employee and account', options, async t => {
  const { request, path, names, person } = await workspace(t);
  await person('Maya');
  for (const name of ['Maya_1', 'Caf\u00e9 \u039cila!']) {
    assert.equal((await request('PATCH', path, { name }, true)).status, 200);
    assert.ok((await names()).some(row => row.name === name && row.account === name));
  }
  assert.equal((await request('POST', path + '/clone', { name: 'Cafe Mila' })).status, 409);
});

test('names are trimmed across writes, the agent can keep its own handle and old slugs never move', options, async t => {
  const { request, path, agent, orgId, creator, names } = await workspace(t);
  const slug = 'helper-' + agent.id;
  const elsewhere = await createAgentAccessWorkspace('Elsewhere');
  t.after(() => elsewhere.drop());
  await elsewhere.person('Available');
  const inactive = await db.update(orgMembers).set({ is_active: false })
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, creator))).returning();
  assert.equal(inactive.length, 1);
  for (const [method, name] of [['PATCH', 'Available'], ['PUT', 'Builder'], ['PATCH', slug]] as const) {
    const res = await request(method, path, { name: '  ' + name + '  ' });
    assert.equal(res.status, 200);
    assert.deepEqual((await names()).find(row => row.slug === slug), { name, account: name, slug });
  }
  const created = await request('POST', '', { name: '  Create helper ', role: 'custom', system_prompt: 'Test' });
  assert.equal(created.status, 201);
  const id = (await created.json()).employee.id;
  assert.equal((await request('POST', '/' + id + '/clone', { name: '  Copy helper  ' })).status, 201);
  for (const name of ['Create helper', 'Copy helper']) {
    assert.ok((await names()).some(row => row.name === name && row.account === name));
  }
  const saved = await request('POST', '/' + id + '/save-as-template', { name: '  Template helper ', slug: randomUUID(), description: 'Test' });
  assert.equal(saved.status, 201);
  assert.equal((await saved.json()).template.name, 'Template helper');
});

test('two simultaneous renames cannot claim the same workspace name', options, async t => {
  const { request, path, other } = await workspace(t);
  const results = await Promise.all([request('PATCH', path, { name: 'Night shift' }, true),
    request('PUT', '/' + other.id, { name: 'NIGHT SHIFT' })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
});

test('an agent cannot acquire a reserved or occupied handle through a clone slug or an alias', options, async t => {
  const { request, path } = await workspace(t);
  assert.equal((await request('POST', path + '/clone', { name: 'First copy', slug: 'defty' })).status, 400);
  assert.equal((await request('POST', path + '/clone', { name: 'Second copy', slug: 'river' })).status, 409);
  for (const alias of ['@River', '@R\u0456ver']) {
    assert.equal((await request('POST', '', { name: 'New helper', role: 'custom', system_prompt: 'Test', handle_aliases: [alias] })).status, 409);
  }
});

test('takeover refuses an unsafe legacy name until an admin renames the agent', options, async t => {
  const { orgId, creator, request, agent, path, names } = await workspace(t);
  await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, creator)));
  await db.update(agentEmployees).set({ name: '  deFTy  ' }).where(eq(agentEmployees.id, agent.id));
  const before = await names();
  assert.equal((await request('POST', path + '/take-over', {})).status, 409);
  assert.deepEqual(await names(), before);
  assert.equal((await request('PATCH', path, { name: 'Repaired' })).status, 200);
  assert.equal((await request('POST', path + '/take-over', {})).status, 200);
  assert.ok((await names()).some(row => row.name === 'Repaired' && row.account === row.name));
});

test('plain mentions cannot reach an older agent named after a human first name', options, async t => {
  const { orgId, owner, agent } = await workspace(t);
  await db.update(agentEmployees).set({ name: 'River' }).where(eq(agentEmployees.id, agent.id));
  assert.equal(await normalizeChatMentions(orgId, '@river hello', owner), '@river hello');
});

for (const method of ['PATCH', 'PUT']) {
  test(method + ' lets an admin repair an ownerless clone without renaming the shared account', options, async t => {
    const { orgId, creator, person, request, agent, path, names } = await workspace(t, 'admin');
    await person('Sam');
    const cloneId = randomUUID(), clone = '/' + cloneId;
    await db.insert(agentEmployees).values({
      id: cloneId, org_id: orgId, user_id: agent.userId, name: 'Sam', slug: 'sam-clone',
      role: 'custom', system_prompt: 'Test', is_byoa: true, created_by: creator, heartbeat_overrides: { owner_left: true },
    });
    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, creator)));
    for (const target of [path, clone]) assert.equal((await request('POST', target + '/take-over', {})).status, 409);
    assert.equal((await request(method, clone, { name: 'River' })).status, 409);
    assert.equal((await request(method, clone, { name: 'Safe copy' })).status, 200);
    assert.deepEqual((await names()).find(row => row.slug === 'sam-clone'),
      { name: 'Safe copy', account: agent.name, slug: 'sam-clone' });

    for (const target of [path, clone]) assert.equal((await request('POST', target + '/take-over', {})).status, 200);
    const after = await names();
    for (const name of [agent.name, 'Safe copy']) assert.ok(after.some(row => row.name === name && row.account === name));
  });
}

test('a takeover cannot put a conflicting sibling name on an old shared account', options, async t => {
  const { orgId, creator, request, agent, other, path, names } = await workspace(t);
  await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, creator)));
  await db.update(agentEmployees).set({ user_id: agent.userId, name: 'River' }).where(eq(agentEmployees.id, other.id));
  const before = await names();
  assert.equal((await request('POST', path + '/take-over', {})).status, 409);
  assert.deepEqual(await names(), before);
});
