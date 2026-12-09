import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, projects, tasks, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { issueEmployeeToken, issuePersonalMcpToken } from '../../src/lib/mcp-token.js';
import { deftyModuleActor, listModuleSummaries } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the "connected Apps" evidence run: an
// owner, a guest, an agent employee and one project with one task. No App is
// installed here: the owner uploads it in the browser. Each person and the
// agent get their own MCP token, valid only in this throwaway database.
// Every person, App and record here is invented. Runs only against a
// disposable test database.
//
// `--defty-apps` prints the Apps Defty can see right now (the same list its
// App tools read), for the browser script to show: no AI model runs.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_APPS_CONNECTED_FIXTURE_PATH;
if (!output) throw new Error('DEFT_APPS_CONNECTED_FIXTURE_PATH is required');

try {
  if (process.argv.includes('--defty-apps')) {
    const fixture = JSON.parse(await readFile(output, 'utf8')) as { orgId: string; owner: { id: string } };
    const apps = await listModuleSummaries(deftyModuleActor({ orgId: fixture.orgId, userId: fixture.owner.id, role: 'owner' }));
    console.log(`DEFTY_APPS ${JSON.stringify(apps.map((app) => ({ slug: app.slug, name: app.name, version: app.version })))}`);
  } else {
    const orgId = randomUUID();
    const ownerId = randomUUID();
    const guestId = randomUUID();
    const agentUserId = randomUUID();
    const employeeId = randomUUID();
    const projectId = randomUUID();
    const password = 'apps-connected-evidence-only';
    const passwordHash = await bcrypt.hash(password, 10);
    const owner = { id: ownerId, name: 'Tomas Reyes', email: `tomas-${ownerId}@example.test` };
    const guest = { id: guestId, name: 'Ines Duarte', email: `ines-${guestId}@example.test` };

    await db.insert(orgs).values({ id: orgId, name: 'Cedar Ridge Builders', slug: `cedar-ridge-${orgId}`, timezone: 'UTC' });
    await db.insert(users).values([
      { ...owner, kind: 'human' as const, password_hash: passwordHash, email_verified: true },
      { ...guest, kind: 'human' as const, password_hash: passwordHash, email_verified: true },
      { id: agentUserId, name: 'Scout Agent', email: `scout-${agentUserId}@example.test`, kind: 'agent' as const, is_agent: true, agent_employee_id: employeeId },
    ]);
    await db.insert(orgMembers).values([
      { org_id: orgId, user_id: ownerId, role: 'owner' as const },
      { org_id: orgId, user_id: guestId, role: 'guest' as const },
      { org_id: orgId, user_id: agentUserId, role: 'member' as const },
    ]);
    await db.insert(onboardingState).values([{ user_id: ownerId, completed: true }, { user_id: guestId, completed: true }]);
    await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, created_by)
      VALUES (${employeeId}, ${orgId}, ${agentUserId}, 'Scout Agent', ${`scout-${employeeId}`}, 'custom', 'Made-up agent for the evidence run.', 'standard', ${ownerId})`);

    // One project with one task, to link an App record to.
    await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Site works', prefix: 'SITE', lead_id: ownerId, task_counter: 1 });
    await db.insert(tasks).values({
      id: randomUUID(), org_id: orgId, project_id: projectId, number: 1, title: 'Book the scaffold check',
      status: 'todo' as const, priority: 'p2' as const, created_by: ownerId,
    });

    // Each person's own token, as Settings > MCP issues it, and the agent's token.
    const ownerToken = await issuePersonalMcpToken({
      orgId, userId: ownerId, name: 'Tomas’s assistant',
      scopes: ['read:workspace', 'write:workspace', 'read:modules', 'write:modules'], createdBy: ownerId,
    });
    const guestToken = await issuePersonalMcpToken({
      orgId, userId: guestId, name: 'Ines’s assistant', scopes: ['read:workspace', 'read:modules'], createdBy: guestId,
    });
    const agentToken = await issueEmployeeToken(orgId, employeeId);

    await writeFile(output, JSON.stringify({
      orgId,
      password,
      owner,
      guest,
      agentName: 'Scout Agent',
      projectId,
      task: { identifier: 'SITE-1', title: 'Book the scaffold check' },
      tokens: { owner: ownerToken.raw, guest: guestToken.raw, agent: agentToken },
      app: { slug: 'site-inspections', name: 'Site inspections', collectionKey: 'inspections', collectionName: 'Inspections' },
    }, null, 2));
    console.log('Synthetic connected-Apps evidence fixture saved; no real workspace used.');
  }
} finally {
  await closeDb();
}
