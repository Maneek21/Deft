import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #771: Rosa (owner) is in
// #general (public), #site-leads and #budget (both private); Gil is a guest in
// #general and #site-leads only. Every person here is invented. Runs only
// against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_CHAT_POLISH_FIXTURE_PATH;
if (!output) throw new Error('DEFT_CHAT_POLISH_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'chat-polish-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string, role: 'owner' | 'guest') => ({ key, role, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    rosa: person('rosa', 'Rosa Marin', 'owner'),
    gil: person('gil', 'Gil Moreno', 'guest'),
  };
  const space = (name: string, type: 'public' | 'private') => ({ id: randomUUID(), name, type });
  const all = {
    general: space('general', 'public'),
    siteLeads: space('site-leads', 'private'),
    budget: space('budget', 'private'),
  };
  const members = {
    general: [people.rosa, people.gil],
    siteLeads: [people.rosa, people.gil],
    budget: [people.rosa],
  };

  await db.insert(orgs).values({ id: orgId, name: 'Juniper Row Studio', slug: `juniper-row-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.role });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  for (const [key, s] of Object.entries(all) as Array<[keyof typeof all, (typeof all)[keyof typeof all]]>) {
    await db.insert(spaces).values({ id: s.id, org_id: orgId, name: s.name, type: s.type, created_by: people.rosa.id });
    for (const p of members[key]) await db.insert(spaceMembers).values({ space_id: s.id, user_id: p.id });
  }

  await writeFile(output, JSON.stringify({
    orgId, password, spaces: all,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email, role: p.role }])),
  }, null, 2));
  console.log('Synthetic chat-polish evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
