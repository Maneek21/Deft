import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of keyword alerts (#851):
// Jordan Vale writes in #launch-room and has saved the keyword "invoice"
// himself (so the run shows the sender is never alerted for his own message);
// Pia Park is in the room with no keywords yet and saves hers in Settings ->
// Profile during the run; Tia Chen is in the room with no keywords. Every
// person here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_KEYWORD_FIXTURE_PATH;
if (!output) throw new Error('DEFT_KEYWORD_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const password = 'keyword-alerts-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string, keywords: string[]) => ({
    key, id: randomUUID(), name, keywords, email: `${key}-${randomUUID()}@example.test`,
  });
  const people = {
    jordan: person('jordan', 'Jordan Vale', ['invoice']),
    pia: person('pia', 'Pia Park', []),
    tia: person('tia', 'Tia Chen', []),
  };
  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Studio', slug: `harbor-lane-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({
      id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
      ...(p.keywords.length > 0 ? { notification_preferences: { keywords: p.keywords }, notification_keywords: p.keywords } : {}),
    });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'jordan' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'launch-room', type: 'public', created_by: people.jordan.id });
  for (const p of Object.values(people)) await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id });
  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'launch-room',
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
    keywords: 'invoice, go live',
    words: 'The Invoice for <Harbor> & Co is ready to send',
  }, null, 2));
  console.log('Synthetic keyword-alerts evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
