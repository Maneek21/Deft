import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #777: Owen and Mia are in
// #site-photos, where Owen started two threads (the kitchen wall and the roof
// flashing). No files are seeded: the browser script has Owen upload the
// pictures and a PDF through the real upload route and reply with them, so the
// bytes live where the API serves them from. Every person and company here is
// invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_THREAD_PICTURES_FIXTURE_PATH;
if (!output) throw new Error('DEFT_THREAD_PICTURES_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const kitchenId = randomUUID();
  const roofId = randomUUID();
  const password = 'thread-pictures-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    owen: person('owen', 'Owen Price'),
    mia: person('mia', 'Mia Chen'),
  };

  await db.insert(orgs).values({ id: orgId, name: 'Fernhill Renovations', slug: `fernhill-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'owen' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'site-photos', type: 'public', created_by: people.owen.id });
  for (const p of Object.values(people)) await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id });

  const at = (minutesAgo: number) => sql`now() - (${minutesAgo} * interval '1 minute')`;
  const threads = {
    kitchen: { id: kitchenId, text: 'Kitchen wall after the walk-through today. Photos in the thread.' },
    roof: { id: roofId, text: 'Roof flashing check before Monday.' },
  };
  await db.insert(messages).values({ id: kitchenId, org_id: orgId, space_id: spaceId, user_id: people.owen.id,
    content: threads.kitchen.text, created_at: at(40) as any });
  await db.insert(messages).values({ id: roofId, org_id: orgId, space_id: spaceId, user_id: people.owen.id,
    content: threads.roof.text, created_at: at(30) as any });

  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'site-photos', threads,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
  }, null, 2));
  console.log('Synthetic thread-pictures evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
