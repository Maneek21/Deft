import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #780: #ops has five
// members (Owen, Mia, Max, Nora and Leo) and #design two (Owen and Mia), so
// the header's member count differs between the two channels.
// Every person here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_MEMBER_COUNT_FIXTURE_PATH;
if (!output) throw new Error('DEFT_MEMBER_COUNT_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const opsId = randomUUID();
  const designId = randomUUID();
  const password = 'member-count-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    owen: person('owen', 'Owen Price'),
    mia: person('mia', 'Mia Chen'),
    max: person('max', 'Max Ortiz'),
    nora: person('nora', 'Nora Patel'),
    leo: person('leo', 'Leo Grant'),
  };

  await db.insert(orgs).values({ id: orgId, name: 'Fernhill Print Works', slug: `fernhill-print-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'owen' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: opsId, org_id: orgId, name: 'ops', type: 'public', created_by: people.owen.id });
  await db.insert(spaces).values({ id: designId, org_id: orgId, name: 'design', type: 'public', created_by: people.owen.id });
  for (const p of Object.values(people)) {
    await db.insert(spaceMembers).values({ space_id: opsId, user_id: p.id });
  }
  for (const p of [people.owen, people.mia]) {
    await db.insert(spaceMembers).values({ space_id: designId, user_id: p.id });
  }

  await writeFile(output, JSON.stringify({
    orgId, password,
    spaces: { ops: { id: opsId, name: 'ops', members: 5 }, design: { id: designId, name: 'design', members: 2 } },
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
  }, null, 2));
  console.log('Synthetic member-count evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
