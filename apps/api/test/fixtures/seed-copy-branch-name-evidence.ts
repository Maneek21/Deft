// Evidence fixture for #859 (scripts/copy-branch-name-browser-evidence.mjs).
// Made-up company and people only, in a disposable CI database: "Kestrel Quay
// Boatworks", its owner Ines Varga, and a project "Refit" (prefix REF) whose
// task REF-12 is "Repaint the hull before launch".
// Writes the ids and the shared password to DEFT_BRANCH_NAME_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, projects, tasks } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_BRANCH_NAME_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_BRANCH_NAME_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'branch-name-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const ines = { id: randomUUID(), name: 'Ines Varga', email: `ines.varga-${tag}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Kestrel Quay Boatworks', slug: `kestrel-quay-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${ines.id}, ${ines.email}, ${ines.name}, 'human', false, ${hash}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ines.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: ines.id, completed: true });

  const projectId = randomUUID();
  const taskId = randomUUID();
  const taskTitle = 'Repaint the hull before launch';
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Refit', prefix: 'REF', lead_id: ines.id, task_counter: 12 });
  await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, number: 12, title: taskTitle, created_by: ines.id });

  await writeFile(output, JSON.stringify({
    orgId, password, ines, projectId, taskId, taskKey: 'REF-12', taskTitle, branch: 'REF-12-repaint-the-hull-before-launch',
  }, null, 2));
  console.log('Synthetic Copy branch name evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
