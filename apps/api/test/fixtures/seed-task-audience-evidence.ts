// Evidence fixture for who may change who sees a task (#747,
// scripts/task-audience-browser-evidence.mjs). Made-up company and people
// only, in a disposable CI database: "Tidewell Studio", its owner Cora Lind
// (lead of the project "Harbor Ops" and creator of its two tasks), and three
// members of its space: Ana Reyes and Dev Patel, whom the first task will
// name, and Ben Okafor, whom it will not.
// Writes the ids and the shared password to DEFT_TASK_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_TASK_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_TASK_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'task-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const person = (name: string, role: 'owner' | 'member') => ({
    id: randomUUID(), name, role,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}-${tag}@example.test`,
  });
  const cora = person('Cora Lind', 'owner');
  const ana = person('Ana Reyes', 'member');
  const dev = person('Dev Patel', 'member');
  const ben = person('Ben Okafor', 'member');
  const people = [cora, ana, dev, ben];

  await db.insert(orgs).values({ id: orgId, name: 'Tidewell Studio', slug: `tidewell-${tag}`, settings: { onboarding_completed: true } });
  for (const p of people) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
      VALUES (${p.id}, ${p.email}, ${p.name}, 'human', false, ${hash}, true)`);
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.role });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }

  const space = { id: randomUUID(), name: 'Harbor Ops' };
  await db.insert(spaces).values({ id: space.id, org_id: orgId, name: space.name, type: 'private', created_by: cora.id,
    description: 'Crane and berth work' });
  for (const p of people) await db.insert(spaceMembers).values({ space_id: space.id, user_id: p.id });

  const project = { id: randomUUID(), name: 'Harbor Ops', prefix: 'HRB' };
  await db.execute(sql`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
    VALUES (${project.id}, ${orgId}, ${project.name}, ${project.prefix}, ${cora.id}, 2)`);
  await db.execute(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${project.id}, ${space.id})`);

  const crane = { id: randomUUID(), number: 1, title: 'Berth 4 crane inspection' };
  const lighting = { id: randomUUID(), number: 2, title: 'Berth 2 lighting check' };
  for (const t of [crane, lighting]) {
    await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status)
      VALUES (${t.id}, ${orgId}, ${project.id}, ${t.number}, ${t.title}, ${cora.id}, ${t === crane ? ana.id : null}, 'todo')`);
  }

  await writeFile(output, JSON.stringify({ orgId, password, cora, ana, dev, ben, space, project, crane, lighting }, null, 2));
  console.log('Synthetic task audience evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
