import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { issuePersonalMcpToken } from '../../src/lib/mcp-token.js';
import { humanModuleActor, installModuleFromManifest } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #727: a person's own
// MCP token proposes a bulk import into an App that is closed to Defty and
// agents, and that person approves it in Deft. Every person, App and record
// here is invented, and the token is valid only in this throwaway database.
// Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_BULK_PERSON_FIXTURE_PATH;
if (!output) throw new Error('DEFT_BULK_PERSON_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const personId = randomUUID();
  const memberId = randomUUID();
  const slug = 'equipment-register';
  const password = 'bulk-person-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values({
    id: orgId, name: 'Harbour Works', slug: `harbour-works-${orgId}`, timezone: 'UTC',
  });
  const people = [
    { id: personId, name: 'Asha Verma', email: `asha-${personId}@example.test`, role: 'owner' as const },
    { id: memberId, name: 'Cleo Park', email: `cleo-${memberId}@example.test`, role: 'member' as const },
  ];
  await db.insert(users).values(people.map((person) => ({
    id: person.id, name: person.name, email: person.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values(people.map((person) => ({ org_id: orgId, user_id: person.id, role: person.role })));
  await db.insert(onboardingState).values(people.map((person) => ({ user_id: person.id, completed: true })));

  const actor = humanModuleActor({ orgId, userId: personId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(actor, {
    schema_version: '1',
    id: 'test.evidence.equipment-register',
    slug,
    version: '1.0.0',
    name: 'Equipment register',
    collections: [{
      key: 'assets',
      name: 'Assets',
      singular_name: 'Asset',
      fields: [
        { key: 'serial', label: 'Serial', type: 'text', required: true },
        { key: 'item', label: 'Item', type: 'text' },
        { key: 'location', label: 'Location', type: 'text' },
      ],
      search: { title_field: 'serial', fields: ['serial', 'item'] },
      views: [{ key: 'all', name: 'All assets', type: 'table', fields: ['serial', 'item', 'location'] }],
    }],
  }, { source: 'sideloaded' });
  // A new App starts closed to Defty and agents; nobody opens it here.
  if (installation.agent_access !== 'none') {
    throw new Error(`The App should start closed to agents, not ${installation.agent_access}`);
  }

  // The person's own token, as Settings > MCP issues it, for an outside assistant.
  const token = await issuePersonalMcpToken({
    orgId, userId: personId, name: 'Asha’s assistant',
    scopes: ['read:workspace', 'write:workspace', 'read:modules', 'write:modules'], createdBy: personId,
  });

  await writeFile(output, JSON.stringify({
    orgId,
    password,
    person: { id: personId, name: people[0]!.name, email: people[0]!.email },
    token: token.raw,
    slug,
    appName: 'Equipment register',
    collectionKey: 'assets',
    moduleId: installation.module_id,
    manifestDigest: installation.manifest_digest,
  }, null, 2));
  console.log('Synthetic bulk-import evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
