// Evidence fixture for the phone chat header (#834, scripts/chat-header-browser-evidence.mjs).
// Made-up people and a made-up company only, in a disposable CI database:
// "Juniper Ridge Studio" with Jordan Vale (owner) and Riley Moss (member).
// The channel and its messages are made through the API by the journey.
// Writes the ids and the shared password to DEFT_HEADER_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_HEADER_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_HEADER_EVIDENCE_FIXTURE is required');

try {
  const orgId = randomUUID();
  const people = {
    jordan: { id: randomUUID(), name: 'Jordan Vale', email: `jordan.vale-${orgId.slice(0, 8)}@example.test`, role: 'owner' },
    riley: { id: randomUUID(), name: 'Riley Moss', email: `riley.moss-${orgId.slice(0, 8)}@example.test`, role: 'member' },
  } as const;
  const password = 'header-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values({ id: orgId, name: 'Juniper Ridge Studio', slug: `juniper-ridge-${orgId.slice(0, 8)}`, settings: { onboarding_completed: true } });
  await db.insert(users).values(Object.values(people).map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: hash, email_verified: true,
  })));
  await db.insert(orgMembers).values(Object.values(people).map((p) => ({ org_id: orgId, user_id: p.id, role: p.role })));
  await db.insert(onboardingState).values(Object.values(people).map((p) => ({ user_id: p.id, completed: true })));

  await writeFile(output, JSON.stringify({
    orgId, password,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email, role: p.role }])),
  }, null, 2));
  console.log('Synthetic chat-header evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
