// Seed for the notification-card evidence pack (#723). Runs on CI only, against a disposable database.
// The person and the company here are made up: Asha Verma, the owner of Harbor Events Co.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, spaces, spaceMembers } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'card-evidence-only';
  const owner = { id: randomUUID(), name: 'Asha Verma', email: `asha-${randomUUID().slice(0, 8)}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Events Co', slug: `harbor-events-${orgId}`, settings: { onboarding_completed: true } });
  await db.insert(users).values({
    id: owner.id, name: owner.name, email: owner.email, kind: 'human' as const,
    password_hash: await bcrypt.hash(password, 10), email_verified: true,
  });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: owner.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: owner.id, completed: true });
  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'Launch room', type: 'public', created_by: owner.id });
  await db.insert(spaceMembers).values({ space_id: spaceId, user_id: owner.id });

  await writeFile(output, JSON.stringify({ orgId, orgName: 'Harbor Events Co', password, owner }, null, 2));
  console.log('Synthetic notification-card evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
