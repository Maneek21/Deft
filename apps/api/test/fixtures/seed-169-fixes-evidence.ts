import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { agentEmployees, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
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

try {
  let fixture: unknown;
  if (process.env.EVIDENCE_SEED === 'seats') {
    const studio = await workspace('Northstar Studio', [{ name: 'Clara Sato', role: 'owner' }, { name: 'Ben Patel', role: 'member' }]);
    const totpSecret = generateTwoStepSecret();
    await db.insert(userTwoStep).values({ user_id: studio.owner.id, secret_encrypted: encrypt(totpSecret), confirmed_at: new Date(Date.now() - 120_000), last_used_step: 0, failed_attempts: 0 });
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
