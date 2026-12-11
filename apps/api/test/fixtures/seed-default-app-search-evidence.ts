// Evidence fixture for #758 (scripts/default-app-search-browser-evidence.mjs).
// Made-up company and people only, in a disposable CI database: "Kestrel Quay
// Boatworks", its owner Ines Varga, a project "Refit" with one task, and an
// uploaded "Boat register" App whose file has no search block. Its records are
// named by their "Name" field; one of them is saved as before #758 (no search
// title) and given its title by the backfill, as a deploy does.
// Writes the ids and the shared password to DEFT_APP_SEARCH_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { and, eq, sql } from 'drizzle-orm';
import { moduleRecords, onboardingState, orgMembers, orgs, projects, tasks } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import {
  backfillDefaultModuleRecordSearch,
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
} from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_APP_SEARCH_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_APP_SEARCH_EVIDENCE_FIXTURE is required');

const manifest = {
  schema_version: '1',
  id: 'com.example.boat-register',
  slug: 'boat-register',
  version: '1.0.0',
  name: 'Boat register',
  collections: [{
    key: 'boats',
    name: 'Boats',
    // No search block. "Code" comes first; "Name" is the title.
    fields: [
      { key: 'code', label: 'Code', type: 'text' },
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'notes', label: 'Notes', type: 'long_text' },
    ],
  }],
};

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'app-search-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const ines = { id: randomUUID(), name: 'Ines Varga', email: `ines.varga-${tag}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Kestrel Quay Boatworks', slug: `kestrel-quay-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${ines.id}, ${ines.email}, ${ines.name}, 'human', false, ${hash}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ines.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: ines.id, completed: true });

  const projectId = randomUUID();
  const taskId = randomUUID();
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Refit', prefix: 'REF', lead_id: ines.id, task_counter: 1 });
  await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, number: 1, title: 'Repaint the hull', created_by: ines.id });

  const owner = humanModuleActor({ orgId, userId: ines.id, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(owner, manifest, { source: 'sideloaded' });
  const boats: Array<{ id: string; code: string; name: string; notes: string }> = [];
  for (const boat of [
    { code: 'BT-17', name: 'Saltmarsh Wren', notes: 'Keel inspected by the yardmaster' },
    { code: 'BT-20', name: 'Sandpiper Rose', notes: 'Saved before the change' },
  ]) {
    const created = await createModuleRecord(owner, {
      module_id: installed.module_id,
      collection_key: 'boats',
      data: boat,
      relations: {},
      expected_manifest_digest: installed.manifest_digest,
      idempotency_key: `seed-${boat.code}-${tag}`,
    });
    boats.push({ id: created.record!.id, ...boat });
  }
  // Sandpiper Rose as saved before #758: no search title, so nothing finds it until the backfill runs.
  const legacy = boats[1]!;
  await db.update(moduleRecords).set({ search_title: '', search_subtitle: null, search_text: '' })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, legacy.id)));
  const filled = await backfillDefaultModuleRecordSearch(50);
  const [row] = await db.select({ title: moduleRecords.search_title }).from(moduleRecords)
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, legacy.id)));
  if (row?.title !== legacy.name) throw new Error('the backfill did not give the older record its title');

  await writeFile(output, JSON.stringify({
    orgId, password, ines, projectId, taskId, taskTitle: 'Repaint the hull',
    app: { slug: installed.slug, name: manifest.name, collection: 'Boats' }, boats, backfilled: filled,
  }, null, 2));
  console.log('Synthetic App search evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
