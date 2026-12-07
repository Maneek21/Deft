// Seed for the release 165 evidence pack (Docs core + Sheets). Runs on CI only, against a disposable
// database. Every person and company here is made up.
//
// It writes two workspaces, so "another workspace" can be shown as refused:
//   Harbor Events Co  : Asha Verma (owner), Rohan Iyer (member, the colleague who edits live),
//                       Meera Nair (member with no access to the private drive), Kabir Sethi (guest)
//   Pinewood Studio   : Lena Fischer (owner)
// plus one project with three tasks, for the live task view inside a document.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, spaces, spaceMembers, projects, tasks } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const password = 'docs-sheets-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const owner = person('Asha Verma', 'asha');
  const colleague = person('Rohan Iyer', 'rohan');
  const member = person('Meera Nair', 'meera');
  const guest = person('Kabir Sethi', 'kabir');
  const outsider = person('Lena Fischer', 'lena');
  const people = [owner, colleague, member, guest, outsider];

  await db.insert(orgs).values([
    { id: orgId, name: 'Harbor Events Co', slug: `harbor-events-${orgId}`, settings: { onboarding_completed: true } },
    { id: otherOrgId, name: 'Pinewood Studio', slug: `pinewood-studio-${otherOrgId}`, settings: { onboarding_completed: true } },
  ]);
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner.id, role: 'owner' },
    { org_id: orgId, user_id: colleague.id, role: 'member' },
    { org_id: orgId, user_id: member.id, role: 'member' },
    { org_id: orgId, user_id: guest.id, role: 'guest' },
    { org_id: otherOrgId, user_id: outsider.id, role: 'owner' },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  const teamSpaceId = randomUUID();
  const guestSpaceId = randomUUID();
  const otherSpaceId = randomUUID();
  await db.insert(spaces).values([
    { id: teamSpaceId, org_id: orgId, name: 'Launch room', type: 'public', created_by: owner.id },
    { id: guestSpaceId, org_id: orgId, name: 'Vendor room', type: 'private', created_by: owner.id },
    { id: otherSpaceId, org_id: otherOrgId, name: 'Studio floor', type: 'public', created_by: outsider.id },
  ]);
  await db.insert(spaceMembers).values([
    ...[owner, colleague, member].map((p) => ({ space_id: teamSpaceId, user_id: p.id })),
    { space_id: guestSpaceId, user_id: owner.id },
    { space_id: guestSpaceId, user_id: guest.id },
    { space_id: otherSpaceId, user_id: outsider.id },
  ]);

  const projectId = randomUUID();
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Spring Launch', prefix: 'SPR', lead_id: owner.id, task_counter: 3 });
  const ownerTask = 'Book the venue';
  const ownerTask2 = 'Confirm the caterer';
  const colleagueTask = 'Draft the press note';
  await db.insert(tasks).values([
    { id: randomUUID(), org_id: orgId, project_id: projectId, number: 1, title: ownerTask, status: 'todo', priority: 'p1', assignee_id: owner.id, created_by: owner.id },
    { id: randomUUID(), org_id: orgId, project_id: projectId, number: 2, title: ownerTask2, status: 'in_progress', priority: 'p2', assignee_id: owner.id, created_by: owner.id },
    { id: randomUUID(), org_id: orgId, project_id: projectId, number: 3, title: colleagueTask, status: 'todo', priority: 'p1', assignee_id: colleague.id, created_by: owner.id },
  ]);

  await writeFile(output, JSON.stringify({
    orgId, otherOrgId, orgName: 'Harbor Events Co', otherOrgName: 'Pinewood Studio', password,
    owner, colleague, member, guest, outsider, projectId, ownerTask, ownerTask2, colleagueTask,
  }, null, 2));
  console.log('Synthetic docs + sheets evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
