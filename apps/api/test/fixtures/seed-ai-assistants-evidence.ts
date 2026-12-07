// Evidence fixture for the AI-assistants evidence job (scripts/ai-assistants-evidence).
// Made-up people and one made-up company only, in a disposable CI database:
// - "Larkspur Field Studio": Mira (owner), Rohan and Tomas (members) and Gale (guest).
// Everything else (drives, documents, apps, tokens) is made over the HTTP API by the
// evidence script, as a person would make it. Writes the ids and the shared password to
// AI_EVIDENCE_FIXTURE, which is never uploaded.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.AI_EVIDENCE_FIXTURE;
if (!output) throw new Error('AI_EVIDENCE_FIXTURE is required');

try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const people = {
    mira: { id: randomUUID(), name: 'Mira Solberg', email: `mira.solberg-${tag}@example.test`, role: 'owner' },
    rohan: { id: randomUUID(), name: 'Rohan Achterberg', email: `rohan.achterberg-${tag}@example.test`, role: 'member' },
    tomas: { id: randomUUID(), name: 'Tomas Ilves', email: `tomas.ilves-${tag}@example.test`, role: 'member' },
    gale: { id: randomUUID(), name: 'Gale Finch', email: `gale.finch-${tag}@example.test`, role: 'guest' },
  } as const;
  const password = 'ai-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values([
    { id: orgId, name: 'Larkspur Field Studio', slug: `larkspur-field-${tag}`, settings: { onboarding_completed: true } },
  ]);
  await db.insert(users).values(Object.values(people).map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: hash, email_verified: true,
  })));
  await db.insert(orgMembers).values(Object.values(people).map((p) => ({ org_id: orgId, user_id: p.id, role: p.role })));
  await db.insert(onboardingState).values(Object.values(people).map((p) => ({ user_id: p.id, completed: true })));

  await writeFile(output, JSON.stringify({ orgId, password, people }, null, 2));
  console.log('Synthetic AI-assistants evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
