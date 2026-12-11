// Evidence fixture for message search paging (#846, scripts/search-paging-browser-evidence.mjs).
// Made-up people and a made-up company only, in a disposable CI database:
// "Harbor Lane Bakery" with Jordan Vale (owner) and Riley Moss (member).
// #launch-crew (public, both are in it) holds 25 messages that match "launch";
// #budget-room (private, Jordan only) holds 4 more that Riley must never see.
// Writes the ids and the shared password to DEFT_SEARCH_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_SEARCH_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_SEARCH_EVIDENCE_FIXTURE is required');

try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const people = {
    jordan: { id: randomUUID(), name: 'Jordan Vale', email: `jordan.vale-${tag}@example.test`, role: 'owner' },
    riley: { id: randomUUID(), name: 'Riley Moss', email: `riley.moss-${tag}@example.test`, role: 'member' },
  } as const;
  const password = 'search-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Bakery', slug: `harbor-lane-${tag}`, settings: { onboarding_completed: true } });
  await db.insert(users).values(Object.values(people).map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: hash, email_verified: true,
  })));
  await db.insert(orgMembers).values(Object.values(people).map((p) => ({ org_id: orgId, user_id: p.id, role: p.role })));
  await db.insert(onboardingState).values(Object.values(people).map((p) => ({ user_id: p.id, completed: true })));

  const crew = randomUUID();
  const budget = randomUUID();
  await db.insert(spaces).values([
    { id: crew, org_id: orgId, name: 'launch-crew', type: 'public', created_by: people.jordan.id },
    { id: budget, org_id: orgId, name: 'budget-room', type: 'private', created_by: people.jordan.id },
  ]);
  await db.insert(spaceMembers).values([
    { space_id: crew, user_id: people.jordan.id },
    { space_id: crew, user_id: people.riley.id },
    { space_id: budget, user_id: people.jordan.id },
  ]);
  // One a minute, oldest first, all before now: item 25 is the newest.
  const start = Date.now() - 60 * 60 * 1000;
  const crewMessages = Array.from({ length: 25 }, (_, i) => ({
    id: randomUUID(), org_id: orgId, space_id: crew, user_id: people.jordan.id,
    content: `Launch checklist item ${i + 1}`, created_at: new Date(start + i * 60_000),
  }));
  const budgetMessages = Array.from({ length: 4 }, (_, i) => ({
    id: randomUUID(), org_id: orgId, space_id: budget, user_id: people.jordan.id,
    content: `Launch budget line ${i + 1}`, created_at: new Date(start + 30 * 60_000 + i * 60_000),
  }));
  await db.insert(messages).values([...crewMessages, ...budgetMessages]);

  await writeFile(output, JSON.stringify({
    orgId, password, spaces: { crew, budget },
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email, role: p.role }])),
  }, null, 2));
  console.log('Synthetic search-paging evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
