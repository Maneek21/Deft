import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { agentEmployees, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { seatStatements } from '@deft/db/seat-statements';
import { userTwoStep } from '@deft/db/two-step';
import { closeDb, db } from '../../src/lib/db.js';
import { encrypt } from '../../src/lib/encryption.js';
import { ensureDeftyDm, ensureDeftyMembership } from '../../src/lib/ensure-defty-membership.js';
import { issueEmployeeToken } from '../../src/lib/mcp-token.js';
import { setOrgAPIKey } from '../../src/lib/org-ai-config.js';
import { generateTwoStepSecret } from '../../src/lib/two-step.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds made-up workspaces for the evidence run. EVIDENCE_SEED=workspaces:
// one with no AI key, and one with an agent and no projects.
// EVIDENCE_SEED=seats: a fresh workspace whose owner signs in with two steps.
// EVIDENCE_SEED=resumed: the same, with a stored seat limit that expired three days ago.
// Every person and key here is invented. Disposable test database only.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('EVIDENCE_FIXTURE_PATH is required');
const password = 'made-up-evidence-password';

async function workspace(name: string, people: Array<{ name: string; role: 'owner' | 'member' }>) {
  const orgId = randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);
  await db.insert(orgs).values({ id: orgId, name, slug: `${name.toLowerCase().replaceAll(' ', '-')}-${orgId.slice(0, 8)}`, timezone: 'UTC' });
  const members = [];
  for (const person of people) {
    const id = randomUUID();
    const email = `${person.name.split(' ')[0]!.toLowerCase()}-${id.slice(0, 8)}@example.test`;
    await db.insert(users).values({ id, name: person.name, email, kind: 'human', password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role: person.role });
    await db.insert(onboardingState).values({ user_id: id, completed: true });
    members.push({ id, name: person.name, email });
  }
  const deftyId = await ensureDeftyMembership(orgId);
  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'general', type: 'public', is_default: true, created_by: members[0]!.id });
  await db.insert(spaceMembers).values([...members.map((member) => member.id), deftyId].map((user_id) => ({ space_id: spaceId, user_id })));
  return { orgId, spaceId, password, owner: members[0]!, deftyDmId: await ensureDeftyDm(orgId, members[0]!.id) };
}

/** A limit accepted ten days ago, valid for seven, signed with the published test key. */
async function storeExpiredSeatLimit(workspaceKey: string, seats: number) {
  const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, 'seat-statement-v1.json'), 'utf8')) as { keys: { signing: { private_key: string } } };
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(vectors.keys.signing.private_key, 'base64url')]),
    format: 'der', type: 'pkcs8',
  });
  const issued = Math.floor(Date.now() / 1000) - 10 * 86_400;
  const expires = issued + 7 * 86_400;
  const payload = `{"cell_id":"${workspaceKey}","seats":${seats},"version":1,"issued_at":${issued},"expires_at":${expires}}`;
  const input = `deft-seat-v1.${Buffer.from(payload, 'ascii').toString('base64url')}`;
  await db.insert(seatStatements).values({ cell_id: workspaceKey, token: `${input}.${sign(null, Buffer.from(input, 'ascii'), key).toString('base64url')}`,
    seats, version: 1, issued_at: issued, expires_at: expires, highest_version: 1 });
}

try {
  let fixture: unknown;
  if (process.env.EVIDENCE_SEED === 'seats' || process.env.EVIDENCE_SEED === 'resumed') {
    const studio = await workspace('Northstar Studio', [{ name: 'Clara Sato', role: 'owner' }, { name: 'Ben Patel', role: 'member' }]);
    const totpSecret = generateTwoStepSecret();
    await db.insert(userTwoStep).values({ user_id: studio.owner.id, secret_encrypted: encrypt(totpSecret), confirmed_at: new Date(Date.now() - 120_000), last_used_step: 0, failed_attempts: 0 });
    if (process.env.EVIDENCE_SEED === 'resumed') await storeExpiredSeatLimit(process.env.EVIDENCE_WORKSPACE_ID!, 5);
    fixture = { ...studio, totpSecret, seats: 5, seatsInUse: 2 };
  } else {
    const keyless = await workspace('Beacon Labs', [{ name: 'Kai Moreno', role: 'owner' }]);
    const harbor = await workspace('Harbor Studio', [{ name: 'Mei Lin Zhang', role: 'owner' }]);
    await setOrgAPIKey(harbor.orgId, 'openai', 'sk-made-up-key-for-this-run-0002');
    const agentUserId = randomUUID();
    const employeeId = randomUUID();
    const slug = 'rowan';
    await db.insert(users).values({ id: agentUserId, name: 'Rowan', kind: 'agent', is_agent: true, email_verified: true });
    await db.insert(orgMembers).values({ org_id: harbor.orgId, user_id: agentUserId, role: 'member' });
    await db.insert(agentEmployees).values({ id: employeeId, org_id: harbor.orgId, user_id: agentUserId, name: 'Rowan', slug, role: 'project_manager',
      system_prompt: 'A made-up agent for this run', trust_level: 'conservative', is_byoa: true, is_active: true, created_by: harbor.owner.id });
    fixture = { keyless, harbor: { ...harbor, agent: { name: 'Rowan', slug, token: await issueEmployeeToken(harbor.orgId, employeeId) } } };
  }
  await writeFile(output, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  console.log('Made-up evidence workspaces saved; no real workspace used.');
} finally {
  await closeDb();
}
