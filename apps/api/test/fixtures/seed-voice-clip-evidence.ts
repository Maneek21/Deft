import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #844: Nora and Leo are in
// #site-updates. Nora records a voice message with the browser's fake
// microphone; Leo plays it. Every person and company here is invented. Runs
// only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_VOICE_CLIP_FIXTURE_PATH;
if (!output) throw new Error('DEFT_VOICE_CLIP_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const spaceId = randomUUID();
  const password = 'voice-clip-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    nora: person('nora', 'Nora Patel'),
    leo: person('leo', 'Leo Brandt'),
  };

  await db.insert(orgs).values({ id: orgId, name: 'Kestrel Builders', slug: `kestrel-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'nora' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'site-updates', type: 'public', created_by: people.nora.id });
  for (const p of Object.values(people)) await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id });

  await writeFile(output, JSON.stringify({
    orgId, password, spaceId, spaceName: 'site-updates',
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
  }, null, 2));
  console.log('Synthetic voice-clip evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
