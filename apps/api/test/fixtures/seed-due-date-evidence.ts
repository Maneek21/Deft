import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, projects, taskAssignees, tasks, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the due-date evidence run (#749): a viewer
// in New York and one in India, and tasks with due dates around today. Every
// person and task here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_DUE_DATE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_DUE_DATE_FIXTURE_PATH is required');

/** The calendar date `YYYY-MM-DD` in a zone, `offset` days from now. */
function localDay(zone: string, offset = 0): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [y, m, d] = parts.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + offset)).toISOString().slice(0, 10);
}

// "Today" must be the same date for both viewers, or one task cannot be Today
// for both: New York and India share a date from 05:00 to 18:30 UTC. The run
// needs about 20 minutes, so it must start by 18:00 UTC.
const today = localDay('America/New_York');
if (today !== localDay('Asia/Kolkata')) {
  throw new Error(`New York (${today}) and India (${localDay('Asia/Kolkata')}) are on different dates now; run between 05:00 and 18:00 UTC`);
}
const utcMinutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
if (utcMinutes > 18 * 60) throw new Error('Too close to 18:30 UTC, when India moves to the next date; run between 05:00 and 18:00 UTC');
const day = (offset: number) => localDay('America/New_York', offset);
// A fixed date, shown the same way to both viewers, well past day+8.
const fixed = '2026-12-24';
if (fixed <= day(8)) throw new Error(`The fixed date ${fixed} must be after day+8 (${day(8)}); move it`);

try {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const newYorkId = randomUUID();
  const indiaId = randomUUID();
  const projectId = randomUUID();
  const password = 'due-date-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  await db.insert(orgs).values({ id: orgId, name: 'Harbour Works', slug: `harbour-works-${orgId}`, timezone: 'UTC' });
  const people = [
    { id: ownerId, name: 'Asha Verma', email: `asha-${ownerId}@example.test`, role: 'owner' as const, timezone: 'UTC' },
    { id: newYorkId, name: 'Nora Quinn', email: `nora-${newYorkId}@example.test`, role: 'member' as const, timezone: 'America/New_York' },
    { id: indiaId, name: 'Ravi Menon', email: `ravi-${indiaId}@example.test`, role: 'member' as const, timezone: 'Asia/Kolkata' },
  ];
  await db.insert(users).values(people.map((person) => ({
    id: person.id, name: person.name, email: person.email, kind: 'human' as const,
    password_hash: passwordHash, email_verified: true, timezone: person.timezone,
  })));
  await db.insert(orgMembers).values(people.map((person) => ({ org_id: orgId, user_id: person.id, role: person.role })));
  await db.insert(onboardingState).values(people.map((person) => ({ user_id: person.id, completed: true })));
  const list = [
    { number: 1, title: 'Ship the harbour map', due: fixed, assignee: newYorkId },
    { number: 2, title: 'Check the tide table', due: day(0), assignee: newYorkId },
    { number: 3, title: 'Renew the pier permit', due: day(-1), assignee: newYorkId },
    { number: 4, title: 'Order new buoys', due: day(1), assignee: newYorkId },
    // The dashboard lists a person's own tasks (primary assignee), so Ravi has his own today and overdue task.
    { number: 5, title: 'Sweep the boat ramp', due: day(0), assignee: indiaId },
    { number: 6, title: 'Paint the harbour gate', due: day(-1), assignee: indiaId },
    { number: 7, title: 'Inspect the breakwater', due: day(7), assignee: newYorkId },
    { number: 8, title: 'Repaint the jetty signs', due: day(8), assignee: newYorkId },
  ];
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Harbour season', prefix: 'HRB', lead_id: ownerId, task_counter: list.length });
  const rows = list.map((task) => ({ ...task, id: randomUUID() }));
  await db.insert(tasks).values(rows.map((task) => ({
    id: task.id, org_id: orgId, project_id: projectId, number: task.number, title: task.title, status: 'todo' as const,
    priority: 'p2' as const, created_by: ownerId, assignee_id: task.assignee,
    // As every writer stores it: the calendar date at midnight UTC.
    due_date: new Date(`${task.due}T00:00:00.000Z`),
  })));
  // Both viewers see every task in their calendar: the other one is a co-assignee.
  await db.insert(taskAssignees).values(rows.map((task) => ({ task_id: task.id, user_id: task.assignee === indiaId ? newYorkId : indiaId })));
  // One team with the project linked, so the team page counts its tasks.
  const teamId = randomUUID();
  await db.execute(sql`INSERT INTO teams (id, org_id, name, handle, visibility, created_by) VALUES (${teamId}, ${orgId}, 'Harbour crew', 'harbour-crew', 'org', ${ownerId})`);
  for (const member of [newYorkId, indiaId]) {
    await db.execute(sql`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (${randomUUID()}, ${orgId}, ${teamId}, ${member})`);
  }
  await db.execute(sql`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label) VALUES (${randomUUID()}, ${orgId}, ${teamId}, 'project', ${projectId}, 'Harbour season')`);

  await writeFile(output, JSON.stringify({
    password,
    projectId,
    prefix: 'HRB',
    today, fixed, days: { minus1: day(-1), plus1: day(1), plus7: day(7), plus8: day(8) },
    viewers: {
      newYork: { email: people[1]!.email, name: people[1]!.name, zone: 'America/New_York' },
      india: { email: people[2]!.email, name: people[2]!.name, zone: 'Asia/Kolkata' },
    },
    tasks: Object.fromEntries(rows.map((task) => [task.number, { title: task.title, due: task.due, number: task.number }])),
  }, null, 2));
  console.log(`Seeded due-date evidence: today ${today}, day+7 ${day(7)}, fixed ${fixed}`);
} finally {
  await closeDb();
}
