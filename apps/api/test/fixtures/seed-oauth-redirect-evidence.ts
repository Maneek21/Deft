// Evidence fixture for the OAuth redirect URI rule (#730,
// scripts/oauth-redirect-browser-evidence.mjs). One made-up company and
// person only, in a disposable CI database: "Harbor Loom Co" and its owner
// Ines Calder.
//
// Also one connector client stored the way an earlier release could have
// stored it, with a redirect URI the rule now refuses (written here directly:
// registration refuses it today). The URI only sets a marker the script
// looks for; it shows nothing.
// Writes the ids and the shared password to DEFT_OAUTH_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_OAUTH_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_OAUTH_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const owner = { id: randomUUID(), name: 'Ines Calder', email: `ines.calder-${tag}@example.test`, role: 'owner' as const };
  const password = 'oauth-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Loom Co', slug: `harbor-loom-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${owner.id}, ${owner.email}, ${owner.name}, 'human', false, ${hash}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: owner.id, role: owner.role });
  await db.insert(onboardingState).values({ user_id: owner.id, completed: true });

  // A client an earlier release could have stored: its only redirect URI is not https or loopback http.
  const storedBad = {
    clientId: `deft_dcr_${randomUUID()}`,
    name: 'Old Notebook Connector',
    redirectUri: 'javascript://localhost/%0awindow.__oauthEvidenceRan=1//',
  };
  await db.execute(sql`INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, metadata)
    VALUES (${randomUUID()}, ${storedBad.clientId}, ${storedBad.name}, ARRAY[${storedBad.redirectUri}]::text[], '{}'::jsonb)`);

  await writeFile(output, JSON.stringify({ orgId, password, owner, storedBad }, null, 2));
  console.log('Synthetic OAuth redirect evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
