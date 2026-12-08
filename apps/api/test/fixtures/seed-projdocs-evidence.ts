// Seed for the Project Docs evidence pack (a project's Docs tab and a task's linked documents). Runs on CI only,
// against a disposable database. Every person and company here is made up.
//
// Two workspaces, so "another workspace" can be shown as refused:
//   Harbor Events Co : Asha Verma (owner), Meera Nair (member with no access to the private drive),
//                      Kabir Sethi (guest, who sees the project only through the one task that names him)
//   Pinewood Studio  : Lena Fischer (owner)
// One project, Riverside Fair (RVF), with three tasks. Drives and documents are made by the script through the API.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, projects, tasks } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const password = 'projdocs-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const owner = person('Asha Verma', 'asha');
  const member = person('Meera Nair', 'meera');
  const guest = person('Kabir Sethi', 'kabir');
  const outsider = person('Lena Fischer', 'lena');
  const people = [owner, member, guest, outsider];

  await db.insert(orgs).values([
    { id: orgId, name: 'Harbor Events Co', slug: `harbor-events-${orgId}`, settings: { onboarding_completed: true } },
    { id: otherOrgId, name: 'Pinewood Studio', slug: `pinewood-studio-${otherOrgId}`, settings: { onboarding_completed: true } },
  ]);
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner.id, role: 'owner' },
    { org_id: orgId, user_id: member.id, role: 'member' },
    { org_id: orgId, user_id: guest.id, role: 'guest' },
    { org_id: otherOrgId, user_id: outsider.id, role: 'owner' },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  const projectId = randomUUID();
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Riverside Fair', prefix: 'RVF', lead_id: owner.id, task_counter: 3 });
  const ownerTask = { id: randomUUID(), key: 'RVF-1', title: 'Book the stage' };
  const guestTask = { id: randomUUID(), key: 'RVF-2', title: 'Print the posters' };
  const memberTask = { id: randomUUID(), key: 'RVF-3', title: 'Confirm the food stalls' };
  await db.insert(tasks).values([
    { id: ownerTask.id, org_id: orgId, project_id: projectId, number: 1, title: ownerTask.title, status: 'todo', priority: 'p1', assignee_id: owner.id, created_by: owner.id },
    { id: guestTask.id, org_id: orgId, project_id: projectId, number: 2, title: guestTask.title, status: 'todo', priority: 'p2', assignee_id: guest.id, created_by: owner.id },
    { id: memberTask.id, org_id: orgId, project_id: projectId, number: 3, title: memberTask.title, status: 'in_progress', priority: 'p2', assignee_id: member.id, created_by: owner.id },
  ]);

  await writeFile(output, JSON.stringify({
    orgId, otherOrgId, orgName: 'Harbor Events Co', otherOrgName: 'Pinewood Studio', password,
    owner, member, guest, outsider, projectId, projectName: 'Riverside Fair', ownerTask, guestTask, memberTask,
  }, null, 2));
  console.log('Synthetic project docs evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
