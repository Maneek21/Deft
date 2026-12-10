// Evidence fixture for Drive Home (#710, scripts/drive-home-browser-evidence.mjs).
// Made-up people and companies only, in a disposable CI database:
// - "Juniper Ridge Studio": Jordan (owner, full access to the private drive
//   Launch plans), Riley (member, not in Launch plans; one document there is
//   shared with Riley by the journey) and Gale (guest, no grant).
// - "Harbor & Pine Co": Ola, in that workspace only.
// The documents and files themselves are made through the API by the journey.
// Writes the ids and the shared password to DEFT_HOME_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_HOME_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_HOME_EVIDENCE_FIXTURE is required');

try {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const people = {
    jordan: { id: randomUUID(), name: 'Jordan Vale', email: `jordan.vale-${orgId.slice(0, 8)}@example.test`, org: orgId, role: 'owner' },
    riley: { id: randomUUID(), name: 'Riley Moss', email: `riley.moss-${orgId.slice(0, 8)}@example.test`, org: orgId, role: 'member' },
    gale: { id: randomUUID(), name: 'Gale Finch', email: `gale.finch-${orgId.slice(0, 8)}@example.test`, org: orgId, role: 'guest' },
    ola: { id: randomUUID(), name: 'Ola Brandt', email: `ola.brandt-${otherOrgId.slice(0, 8)}@example.test`, org: otherOrgId, role: 'owner' },
  } as const;
  const password = 'home-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values([
    { id: orgId, name: 'Juniper Ridge Studio', slug: `juniper-ridge-${orgId.slice(0, 8)}`, settings: { onboarding_completed: true } },
    { id: otherOrgId, name: 'Harbor & Pine Co', slug: `harbor-pine-${otherOrgId.slice(0, 8)}`, settings: { onboarding_completed: true } },
  ]);
  await db.insert(users).values(Object.values(people).map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: hash, email_verified: true,
  })));
  await db.insert(orgMembers).values(Object.values(people).map((p) => ({ org_id: p.org, user_id: p.id, role: p.role })));
  await db.insert(onboardingState).values(Object.values(people).map((p) => ({ user_id: p.id, completed: true })));

  // One private drive, Launch plans: only Jordan is in it.
  const launchDriveId = randomUUID();
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${launchDriveId}, ${orgId}, 'Launch plans', 'private', ${people.jordan.id})`);
  await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role, added_by)
    VALUES (${randomUUID()}, ${orgId}, ${launchDriveId}, 'user', ${people.jordan.id}, 'full', ${people.jordan.id})`);

  await writeFile(output, JSON.stringify({
    orgId, otherOrgId, launchDriveId, password,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email, role: p.role }])),
  }, null, 2));
  console.log('Synthetic Drive Home evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
