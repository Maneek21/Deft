import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #769 and #776: Owen, Mia, Max and
// Nora are in #ops. Mia and Max start on "All messages" (in the browser Mia
// switches to "Mentions only", then to "Mute"); Nora is on "Mentions only" and
// never signs in during the journey, so she is offline when @here is posted.
// Every person here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_CHAT_BROADCAST_FIXTURE_PATH;
if (!output) throw new Error('DEFT_CHAT_BROADCAST_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const password = 'chat-broadcast-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    owen: person('owen', 'Owen Price'),
    mia: person('mia', 'Mia Chen'),
    max: person('max', 'Max Ortiz'),
    nora: person('nora', 'Nora Patel'),
  };

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Builders', slug: `harbor-lane-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'owen' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'ops', type: 'public', created_by: people.owen.id });
  for (const p of Object.values(people)) {
    await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id, notification_level: p.key === 'nora' ? 'mentions' : 'all' });
  }

  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'ops',
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
  }, null, 2));
  console.log('Synthetic chat-broadcast evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
