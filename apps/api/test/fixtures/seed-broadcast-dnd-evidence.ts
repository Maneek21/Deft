import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #876 (@all on Do Not
// Disturb): in #launch-room Jordan Vale writes; Pia Park has the room on
// "Mentions only" and turns Do Not Disturb on during the run; Tia Chen is on
// Do Not Disturb and has muted the room; Kay Lund is on Do Not Disturb and
// watches the keyword "gate". Every person here is invented. Runs only
// against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_BROADCAST_FIXTURE_PATH;
if (!output) throw new Error('DEFT_BROADCAST_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const password = 'broadcast-dnd-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    jordan: person('jordan', 'Jordan Vale'),
    pia: person('pia', 'Pia Park'),
    tia: person('tia', 'Tia Chen'),
    kay: person('kay', 'Kay Lund'),
  };
  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Studio', slug: `harbor-lane-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({
      id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
      ...(p.key === 'tia' || p.key === 'kay' ? { status_text: 'Do Not Disturb' } : {}),
      ...(p.key === 'kay' ? { notification_preferences: { keywords: ['gate'] }, notification_keywords: ['gate'] } : {}),
    });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'jordan' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'launch-room', type: 'public', created_by: people.jordan.id });
  for (const p of Object.values(people)) {
    await db.insert(spaceMembers).values({
      space_id: spaceId, user_id: p.id,
      ...(p.key === 'pia' || p.key === 'kay' ? { notification_level: 'mentions' } : {}),
      ...(p.key === 'tia' ? { is_muted: true } : {}),
    });
  }
  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'launch-room',
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
    plain: 'Lunch is in the kitchen',
    broadcast: '@all the yard gate is fixed, crates move at noon',
  }, null, 2));
  console.log('Synthetic broadcast evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
