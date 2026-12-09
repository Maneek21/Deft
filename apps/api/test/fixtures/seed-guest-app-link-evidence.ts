// Evidence fixture for #764 (scripts/guest-app-link-browser-evidence.mjs).
// Made-up company and people only, in a disposable CI database: "Juniper Row
// Studio", its owner Rosa Lind, its member Ada Fenn and its guest Theo Marsh,
// and a Contacts App holding two made-up contacts.
// Writes the ids and the shared password to DEFT_GUEST_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { createModuleRecord, humanModuleActor, installBundledModule } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_GUEST_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_GUEST_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'guest-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const person = (name: string, role: 'owner' | 'member' | 'guest') => ({
    id: randomUUID(), name, role, email: `${name.toLowerCase().replace(/\s+/g, '.')}-${tag}@example.test`,
  });
  const rosa = person('Rosa Lind', 'owner');
  const ada = person('Ada Fenn', 'member');
  const theo = person('Theo Marsh', 'guest');

  await db.insert(orgs).values({ id: orgId, name: 'Juniper Row Studio', slug: `juniper-row-${tag}`, settings: { onboarding_completed: true } });
  for (const p of [rosa, ada, theo]) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
      VALUES (${p.id}, ${p.email}, ${p.name}, 'human', false, ${hash}, true)`);
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.role });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }

  const owner = humanModuleActor({ orgId, userId: rosa.id, role: 'owner' });
  const installation = await installBundledModule(owner, 'contacts');
  const contacts = [];
  for (const name of ['Lena Holt', 'Bram Osei']) {
    const created = await createModuleRecord(owner, {
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      data: { name },
      relations: {},
      expected_manifest_digest: installation.manifest_digest,
      idempotency_key: `seed-${name.replace(/\s+/g, '-').toLowerCase()}-${tag}`,
    });
    contacts.push({ id: created.record!.id, name });
  }

  await writeFile(output, JSON.stringify({ orgId, password, rosa, ada, theo, slug: installation.slug, contacts }, null, 2));
  console.log('Synthetic guest App link evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
