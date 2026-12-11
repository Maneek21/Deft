// Evidence fixture for #865 (scripts/member-count-browser-evidence.mjs).
// Made-up company and people only, in a disposable CI database: "Kestrel Quay
// Boatworks", its owner Ines Varga, and Tomas Reyes and Ada Lindqvist. The
// channel #rigging starts with Ines and Tomas; Ada is in the workspace only.
// Writes the ids and the shared password to DEFT_MEMBER_COUNT_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_MEMBER_COUNT_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_MEMBER_COUNT_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'member-count-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const person = (name: string, handle: string) => ({ id: randomUUID(), name, email: `${handle}-${tag}@example.test` });
  const ines = person('Ines Varga', 'ines.varga');
  const tomas = person('Tomas Reyes', 'tomas.reyes');
  const ada = person('Ada Lindqvist', 'ada.lindqvist');

  await db.insert(orgs).values({ id: orgId, name: 'Kestrel Quay Boatworks', slug: `kestrel-quay-${tag}`, settings: { onboarding_completed: true } });
  for (const p of [ines, tomas, ada]) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: hash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p === ines ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'rigging', type: 'public', created_by: ines.id });
  for (const p of [ines, tomas]) await db.insert(spaceMembers).values({ space_id: spaceId, user_id: p.id });

  await writeFile(output, JSON.stringify({ orgId, password, ines, tomas, ada, spaceId }, null, 2));
  console.log('Synthetic member count evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
