/**
 * Seeds a made-up self-hosted workspace for the custom AI provider address
 * browser evidence (scripts/custom-ai-url-browser-evidence.mjs). Every name,
 * address and password here is invented; no real workspace is used.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_AI_URL_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_AI_URL_EVIDENCE_FIXTURE is required');

try {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const password = 'cedar-peak-demo-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const people = {
    owner: { id: ownerId, name: 'Maren Solis', email: `maren.solis-${ownerId.slice(0, 8)}@example.test`, role: 'owner' as const },
    member: { id: memberId, name: 'Tomas Vega', email: `tomas.vega-${memberId.slice(0, 8)}@example.test`, role: 'member' as const },
  };

  // The orgs table has no settings column; onboarding completion is tracked
  // per person in onboarding_state below.
  await db.insert(orgs).values({ id: orgId, name: 'Cedar Peak Books', slug: `cedar-peak-books-${orgId.slice(0, 8)}` });
  await db.insert(users).values([
    { id: ownerId, name: people.owner.name, email: people.owner.email, kind: 'human', password_hash: passwordHash, email_verified: true },
    { id: memberId, name: people.member.name, email: people.member.email, kind: 'human', password_hash: passwordHash, email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: ownerId, role: 'owner' },
    { org_id: orgId, user_id: memberId, role: 'member' },
  ]);
  await db.insert(onboardingState).values([
    { user_id: ownerId, org_created: true, profile_set: true, completed: true },
    { user_id: memberId, profile_set: true, completed: true },
  ]);

  await writeFile(output, JSON.stringify({ orgId, password, people }, null, 2));
  console.log('Made-up Cedar Peak Books workspace saved for the custom AI address evidence; no real workspace used.');
} finally {
  await closeDb();
}
