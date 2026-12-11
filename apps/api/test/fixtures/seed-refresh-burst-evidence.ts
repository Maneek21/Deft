/**
 * Synthetic workspace for the refresh-burst evidence: twelve made-up people in
 * one workspace, each with a signed-in web session whose access token has
 * already expired (so opening Deft starts with a refresh), plus one more
 * person with a valid session to warm the web server up. Disposable database
 * only. The fixture file holds tokens; it stays on the runner and is never
 * uploaded or printed.
 */
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { users, orgs, orgMembers, onboardingState } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { env } from '../../src/lib/env.js';
import { createWebSession } from '../../src/lib/web-sessions.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_BURST_FIXTURE_PATH;
if (!output) throw new Error('DEFT_BURST_FIXTURE_PATH is required');

const NAMES = ['Ava', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana', 'Ivo', 'Juno', 'Kai', 'Lena'];

try {
  const orgId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Morning office', slug: 'morning-office-' + orgId, settings: { onboarding_completed: true } });
  const people = [];
  for (const name of [...NAMES, 'Warm-up']) {
    const id = randomUUID();
    const email = `${name.toLowerCase()}-${id}@example.test`;
    await db.insert(users).values({ id, name, email, kind: 'human', email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role: 'member' });
    await db.insert(onboardingState).values({ user_id: id, completed: true });
    const pair = await createWebSession({ id, email, org_id: orgId });
    const claims = jwt.decode(pair.refreshToken) as { sid: string };
    // The same session's access token, expired a minute ago: the browser must refresh before anything loads.
    const expiredAccess = jwt.sign(
      { id, email, org_id: orgId, sid: claims.sid, jti: randomUUID(), purpose: 'web-access', exp: Math.floor(Date.now() / 1000) - 60 },
      env.JWT_SECRET,
      { algorithm: 'HS256' },
    );
    people.push({ name, accessToken: name === 'Warm-up' ? pair.accessToken : expiredAccess, refreshToken: pair.refreshToken });
  }
  const [check] = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId));
  if (!check) throw new Error('Workspace was not created');
  await writeFile(output, JSON.stringify({ people: people.slice(0, NAMES.length), warm: people[NAMES.length] }), { mode: 0o600 });
  console.log(`Synthetic refresh-burst workspace saved: ${NAMES.length} people with expired access tokens; no real workspace used.`);
} finally {
  await closeDb();
}
