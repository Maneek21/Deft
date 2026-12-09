import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #767: in #site-crew,
// Ada started a thread and Ben and Eli replied earlier; Eli is on Do Not
// Disturb. Dev is in the channel but never replied. The browser then has Cara
// reply through the app. The earlier messages are written straight to the
// table, so nobody has a notice before Cara's reply. Every person here is
// invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_THREAD_REPLY_FIXTURE_PATH;
if (!output) throw new Error('DEFT_THREAD_REPLY_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const parentId = randomUUID();
  const password = 'thread-reply-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    ada: person('ada', 'Ada Brooks'),
    ben: person('ben', 'Ben Okafor'),
    cara: person('cara', 'Cara Lopez'),
    dev: person('dev', 'Dev Malhotra'),
    eli: person('eli', 'Eli Novak'),
  };

  await db.insert(orgs).values({ id: orgId, name: 'Pinecrest Builders', slug: `pinecrest-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({
      id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
      status_text: p.key === 'eli' ? 'Do Not Disturb' : null,
    });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'ada' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'site-crew', type: 'public', created_by: people.ada.id });
  for (const p of Object.values(people)) await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id });

  const at = (minutesAgo: number) => sql`now() - (${minutesAgo} * interval '1 minute')`;
  await db.insert(messages).values({ id: parentId, org_id: orgId, space_id: spaceId, user_id: people.ada.id,
    content: 'Who can cover the Friday site walk?', created_at: at(30) as any });
  await db.insert(messages).values({ id: randomUUID(), org_id: orgId, space_id: spaceId, user_id: people.ben.id, parent_id: parentId,
    content: 'I can take Friday if someone covers Monday.', created_at: at(20) as any });
  await db.insert(messages).values({ id: randomUUID(), org_id: orgId, space_id: spaceId, user_id: people.eli.id, parent_id: parentId,
    content: 'I am off on Friday, sorry.', created_at: at(15) as any });

  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'site-crew', parentId,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
    reply: 'Monday works for me. I will bring the safety checklist.',
  }, null, 2));
  console.log('Synthetic thread-reply evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
