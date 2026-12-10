import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import {
  agentEmployees, onboardingState, orgMembers, orgs, projects, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { issueEmployeeToken } from '../../src/lib/mcp-token.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #824, the access
// setting "Post messages only" for an AI employee. Larkspur Freight: owner
// Nadia Brook; AI employee Release Scribe (Standard trust, today's tools, an
// MCP key); channels #release-notes and #general (public) and #leadership
// (private, Nadia only); one project for task writes. In the browser Nadia
// switches Release Scribe to "Post messages only" for #release-notes. Every
// person and name here is invented. Runs only against a disposable test
// database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_AGENT_ACCESS_FIXTURE_PATH;
if (!output) throw new Error('DEFT_AGENT_ACCESS_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'agent-access-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const nadia = { id: randomUUID(), name: 'Nadia Brook', email: `nadia-${randomUUID()}@example.test` };
  const channels = {
    releaseNotes: { id: randomUUID(), name: 'release-notes', type: 'public' as const },
    general: { id: randomUUID(), name: 'general', type: 'public' as const },
    leadership: { id: randomUUID(), name: 'leadership', type: 'private' as const },
  };
  const employee = {
    id: randomUUID(),
    userId: randomUUID(),
    name: 'Release Scribe',
    slug: `release-scribe-${orgId.slice(0, 8)}`,
  };
  const project = { id: randomUUID(), name: 'Spring Timetable', prefix: 'SPR' };

  await db.insert(orgs).values({ id: orgId, name: 'Larkspur Freight', slug: `larkspur-${orgId}`, timezone: 'UTC' });
  await db.insert(users).values({ id: nadia.id, name: nadia.name, email: nadia.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: nadia.id, role: 'owner' as const });
  await db.insert(onboardingState).values({ user_id: nadia.id, completed: true });

  // The AI employee, set up the way the API tests set one up: a users row of
  // kind 'agent', a workspace member, an agent_employees row with today's
  // tools (no disabled_tools), and an MCP key for its runtime.
  await db.insert(users).values({
    id: employee.userId, name: employee.name, email: `release-scribe-${randomUUID()}@example.test`,
    kind: 'agent' as const, is_agent: true, agent_employee_id: employee.id, email_verified: true,
  });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: employee.userId, role: 'member' as const });
  await db.insert(agentEmployees).values({
    id: employee.id, org_id: orgId, user_id: employee.userId, name: employee.name, slug: employee.slug,
    role: 'custom', system_prompt: 'Writes short release notes for Larkspur Freight.', trust_level: 'standard', is_byoa: true,
    runtime_kind: 'hermes', wake_mode: 'external_chat', is_active: true, max_daily_actions: 500, created_by: nadia.id,
  });
  const mcpToken = await issueEmployeeToken(orgId, employee.id);

  for (const channel of Object.values(channels)) {
    await db.insert(spaces).values({ id: channel.id, org_id: orgId, name: channel.name, type: channel.type, created_by: nadia.id });
    await db.insert(spaceMembers).values({ space_id: channel.id, user_id: nadia.id });
  }
  await db.insert(spaceMembers).values({ space_id: channels.general.id, user_id: employee.userId });
  await db.insert(projects).values({ id: project.id, org_id: orgId, name: project.name, prefix: project.prefix, lead_id: nadia.id });

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Larkspur Freight', password,
    nadia,
    employee: { ...employee, mcpToken },
    channels,
    project,
  }, null, 2));
  console.log('Synthetic agent-access evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
