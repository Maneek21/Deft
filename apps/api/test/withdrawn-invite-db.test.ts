/**
 * Withdrawing an invitation, against a real database: somebody who is in the workspace already is shown as active and is
 * taken out under People; somebody who cannot sign in yet is taken out with their invitation.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/withdrawn-invite-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { memberRoutes } from '../src/routes/members.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '';

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Withdrawn invitations');
  owner = await ws.person('Olive', 'owner');
});
after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM invites WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

async function request(method: string, path: string, body: object = {}, by = { id: owner, role: 'owner' }) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: by.id, email: address(by.id), sid: randomUUID(), org_id: ws.orgId, role: by.role });
    await next();
  });
  app.route('/members', memberRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const rows = async (query: Parameters<typeof ws.run>[0]) => (await ws.run(query)).rows as Array<Record<string, any>>;
const address = (id: string) => `${id}@test.invalid`;
const active = async (id: string) => (await rows(sql`SELECT is_active FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${id}`))[0]!.is_active as boolean;
const openInvites = (email: string) => rows(sql`SELECT id FROM invites WHERE org_id = ${ws.orgId} AND lower(email) = ${email.toLowerCase()} AND accepted_at IS NULL`);

/** Removed and invited back. `password` and `verified` say what they still have. */
async function returning(name: string, { password, verified = true }: { password: boolean; verified?: boolean }, before: 'member' | 'admin' = 'member') {
  const id = await ws.person(name, before);
  await ws.run(sql`UPDATE users SET password_hash = ${password ? 'set' : null}, email_verified = ${verified} WHERE id = ${id}`);
  assert.equal((await request('DELETE', `/members/${id}`)).status, 200);
  assert.equal((await request('POST', '/members/invite', { email: address(id), role: 'member' })).status, 201);
  return { id, inviteId: (await openInvites(address(id)))[0]!.id as string };
}
/** What the two lists and the page of the person say. */
async function shown(id: string, inviteId: string) {
  const { members, invites, summary } = (await request('GET', '/members/directory')).body;
  const { member, pending_invites: pending } = (await request('GET', `/members/${id}/detail`)).body;
  const row = members.find((one: { id: string }) => one.id === id);
  assert.equal(member.lifecycle_status, row.lifecycle_status);
  assert.equal(pending.length, row.pending_invite_id ? 1 : 0);
  const invite = invites.find((one: { id: string }) => one.id === inviteId);
  assert.equal((await request('GET', '/members/invites')).body.invites.find((one: { id: string }) => one.id === inviteId).status, invite.status);
  return { person: row.lifecycle_status, invite: invite.status, summary };
}

test('somebody invited back who can sign in is active, and is taken out under People and not by their invitation', options, async () => {
  const { id, inviteId } = await returning('Abe', { password: true });
  const { person, invite } = await shown(id, inviteId);
  assert.deepEqual([person, invite], ['active', 'accepted']);

  const refused = await request('DELETE', `/members/invites/${inviteId}`);
  assert.deepEqual([refused.status, refused.body.code], [409, 'INVITE_ACCEPTED']);
  assert.match(refused.body.error, /in the workspace already.*in People and remove them/);
  assert.equal(await active(id), true);
  assert.equal((await openInvites(address(id))).length, 1, 'nothing was half done');

  assert.equal((await request('DELETE', `/members/${id}`)).status, 200);
  assert.equal(await active(id), false);
  assert.equal((await openInvites(address(id))).length, 0);
});

for (const [who, account] of [['has no password', { password: false }], ['has a password and no confirmed address', { password: true, verified: false }]] as const) {
  test(`somebody invited back who ${who} is pending, and withdrawing the invitation takes them out`, options, async () => {
    const { id, inviteId } = await returning('Uma', account);
    const { person, invite } = await shown(id, inviteId);
    assert.deepEqual([person, invite], ['pending', 'pending']);
    assert.equal((await request('DELETE', `/members/invites/${inviteId}`)).status, 200);
    assert.equal(await active(id), false, 'they are not left in the workspace');
    assert.equal((await openInvites(address(id))).length, 0);
  });
}

test('an admin is not sent to remove somebody only the owner can remove', options, async () => {
  const admin = { id: await ws.person('Ada', 'admin'), role: 'admin' };
  const { id, inviteId } = await returning('Finn', { password: true }, 'admin');
  const [invite, removal] = [await request('DELETE', `/members/invites/${inviteId}`, {}, admin), await request('DELETE', `/members/${id}`, {}, admin)];
  assert.deepEqual([invite.status, invite.body.code], [403, 'FORBIDDEN']);
  assert.deepEqual([removal.status, removal.body.error], [403, invite.body.error], 'the same answer as under People');
  assert.equal((await request('DELETE', `/members/invites/${inviteId}`)).body.code, 'INVITE_ACCEPTED');
  assert.equal(await active(id), true);
});

test('an invitation that names no account belongs to the one with its address', options, async () => {
  const { id, inviteId } = await returning('Noor', { password: true });
  const older = async (email: string | null) => {
    const invite = randomUUID();
    await ws.run(sql`INSERT INTO invites (id, org_id, email, token, invited_by) VALUES (${invite}, ${ws.orgId}, ${email}, ${`older-${invite}`}, ${owner})`);
    return invite;
  };
  const spelled = await older(address(id).toUpperCase());
  assert.equal((await shown(id, inviteId)).person, 'active');
  assert.equal((await shown(id, spelled)).invite, 'accepted', 'whatever its capital letters');
  assert.equal((await request('DELETE', `/members/invites/${spelled}`)).status, 409);
  // For somebody who is in no workspace, and one without any address: both can be taken off the list.
  for (const email of [`nobody-${randomUUID()}@test.invalid`, null]) assert.equal((await request('DELETE', `/members/invites/${await older(email)}`)).status, 200);
  assert.equal(await active(id), true);
});

test('an invitation left behind by somebody who is out can be withdrawn, and an accepted one cannot', options, async () => {
  const { id, inviteId } = await returning('Max', { password: true });
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${id}`);
  assert.deepEqual([(await shown(id, inviteId)).person, (await shown(id, inviteId)).invite], ['inactive', 'pending']);
  assert.equal((await request('DELETE', `/members/invites/${inviteId}`)).status, 200);

  const kim = await returning('Kim', { password: true });
  await ws.run(sql`UPDATE invites SET accepted_at = now(), accepted_by = ${kim.id} WHERE id = ${kim.inviteId}`);
  const refused = await request('DELETE', `/members/invites/${kim.inviteId}`);
  assert.deepEqual([refused.status, refused.body.code, refused.body.error], [409, 'INVITE_ACCEPTED', 'Accepted invites cannot be revoked here']);
});
