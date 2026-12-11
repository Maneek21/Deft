import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #847, incoming
// webhooks for channels. Larkspur Freight: owner Nadia Brook, member Omar
// Vance, guest Gwen Ashby; public channel #deploys (all three are members).
// In the run Nadia makes a webhook for #deploys through the API, a
// curl-style post appears in the channel, she revokes it, and the next post
// is refused. Every person and name here is invented. Runs only against a
// disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_CHANNEL_HOOKS_FIXTURE_PATH;
if (!output) throw new Error('DEFT_CHANNEL_HOOKS_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'channel-hooks-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID()}@example.test` });
  const nadia = person('Nadia Brook', 'nadia');
  const omar = person('Omar Vance', 'omar');
  const gwen = person('Gwen Ashby', 'gwen');
  const deploys = { id: randomUUID(), name: 'deploys' };

  await db.insert(orgs).values({ id: orgId, name: 'Larkspur Freight', slug: `larkspur-${orgId}`, timezone: 'UTC' });
  for (const [who, role] of [[nadia, 'owner'], [omar, 'member'], [gwen, 'guest']] as const) {
    await db.insert(users).values({ id: who.id, name: who.name, email: who.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: who.id, role });
    await db.insert(onboardingState).values({ user_id: who.id, completed: true });
  }
  await db.insert(spaces).values({ id: deploys.id, org_id: orgId, name: deploys.name, type: 'public' as const, created_by: nadia.id });
  for (const who of [nadia, omar, gwen]) await db.insert(spaceMembers).values({ space_id: deploys.id, user_id: who.id });

  await writeFile(output, JSON.stringify({ orgId, orgName: 'Larkspur Freight', password, nadia, omar, gwen, deploys }, null, 2));
  console.log('Synthetic channel-hooks evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
