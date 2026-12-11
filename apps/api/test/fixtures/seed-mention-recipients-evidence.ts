import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #871: who is told
// when tagged, and the tagger's note. Fernhill Studio: owner Maya Ortiz,
// members Priya Nand and Sam Reyes. Public channel #budget-room has Maya and
// Priya; Sam can read it but is not a member. Maya and Priya also have a
// direct message. The run makes Maya's document through the API. Every
// person and name here is invented. Runs only against a disposable test
// database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_MENTION_REACH_FIXTURE_PATH;
if (!output) throw new Error('DEFT_MENTION_REACH_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'mention-reach-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID()}@example.test` });
  const maya = person('Maya Ortiz', 'maya');
  const priya = person('Priya Nand', 'priya');
  const sam = person('Sam Reyes', 'sam');
  const budget = { id: randomUUID(), name: 'budget-room' };
  const dm = { id: randomUUID() };

  await db.insert(orgs).values({ id: orgId, name: 'Fernhill Studio', slug: `fernhill-${orgId}`, timezone: 'UTC' });
  for (const [who, role] of [[maya, 'owner'], [priya, 'member'], [sam, 'member']] as const) {
    await db.insert(users).values({ id: who.id, name: who.name, email: who.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: who.id, role });
    await db.insert(onboardingState).values({ user_id: who.id, completed: true });
  }
  await db.insert(spaces).values({ id: budget.id, org_id: orgId, name: budget.name, type: 'public' as const, created_by: maya.id });
  for (const who of [maya, priya]) await db.insert(spaceMembers).values({ space_id: budget.id, user_id: who.id });
  await db.insert(spaces).values({ id: dm.id, org_id: orgId, name: 'dm', type: 'dm' as const, created_by: maya.id });
  for (const who of [maya, priya]) await db.insert(spaceMembers).values({ space_id: dm.id, user_id: who.id });

  await writeFile(output, JSON.stringify({ orgId, orgName: 'Fernhill Studio', password, maya, priya, sam, budget, dm }, null, 2));
  console.log('Synthetic mention-reach evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
