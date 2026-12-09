// Seed for the calls video evidence pack (#791). Runs on CI only, against a disposable database. Every person and
// company here is made up.
//
// One workspace, Lantern Bakery Co:
//   Nisha Rao   owner, on a laptop
//   Tomas Berg  guest, on a phone in dark mode (a guest joins calls in the rooms they belong to)
//   Priya Shah  member, on a laptop in dark mode (the third person in the call)
// One channel, #night-shift, with all three in it.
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
  const password = 'calls-video-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const owner = person('Nisha Rao', 'nisha');
  const guest = person('Tomas Berg', 'tomas');
  const member = person('Priya Shah', 'priya');
  const people = [owner, guest, member];

  await db.insert(orgs).values({ id: orgId, name: 'Lantern Bakery Co', slug: `lantern-bakery-${orgId}`, settings: { onboarding_completed: true } });
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner.id, role: 'owner' },
    { org_id: orgId, user_id: guest.id, role: 'guest' },
    { org_id: orgId, user_id: member.id, role: 'member' },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'night-shift', type: 'public', created_by: owner.id });
  await db.insert(spaceMembers).values(people.map((p) => ({ space_id: spaceId, user_id: p.id })));

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Lantern Bakery Co', password, owner, guest, member, spaceId, spaceName: 'night-shift',
  }, null, 2));
  console.log('Synthetic calls video evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
