import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #772: Owen and Mia are
// in #ops and #design. In #ops, Owen asked about the van keys and Mia replied
// in the thread; Owen also posted a link to a thread that does not exist. In
// #design, Owen asked about the logo colors and Mia replied in the thread. The
// browser then has Owen reply there again (through the API), which gives Mia
// an Inbox "replied in a thread" item. A reply, not the parent: the parent's
// author gets "replied to your message", whose link names no thread. The
// earlier messages are written straight to the table, so nobody has a notice
// before Owen's reply. Every person here is invented. Runs only against a
// disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_THREAD_DEEPLINK_FIXTURE_PATH;
if (!output) throw new Error('DEFT_THREAD_DEEPLINK_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const ops = { id: randomUUID(), name: 'ops', parentId: randomUUID(), replyId: randomUUID(), linkMessageId: randomUUID() };
  const design = { id: randomUUID(), name: 'design', parentId: randomUUID(), replyId: randomUUID() };
  // No message has this id: a link to it names a thread that cannot open.
  const missingThreadId = randomUUID();
  const password = 'thread-deeplink-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (key: string, name: string) => ({ key, id: randomUUID(), name, email: `${key}-${randomUUID()}@example.test` });
  const people = {
    owen: person('owen', 'Owen Price'),
    mia: person('mia', 'Mia Chen'),
  };
  const text = {
    opsParent: 'Who has the van keys for Thursday?',
    opsReply: 'They are in the front office drawer.',
    opsLinkLabel: 'old checklist thread',
    designParent: 'Can someone check the new logo colors?',
    designReply: 'The blue looks too dark on phones.',
    owenReply: 'Good catch. I will try a lighter blue.',
  };

  await db.insert(orgs).values({ id: orgId, name: 'Fernwood Studio', slug: `fernwood-${orgId}`, timezone: 'UTC' });
  for (const p of Object.values(people)) {
    await db.insert(users).values({ id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.key === 'owen' ? 'owner' as const : 'member' as const });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }
  for (const space of [ops, design]) {
    await db.insert(spaces).values({ id: space.id, org_id: orgId, name: space.name, type: 'public', created_by: people.owen.id });
    for (const p of Object.values(people)) await db.insert(spaceMembers).values({ space_id: space.id, user_id: p.id });
  }

  const at = (minutesAgo: number) => sql`now() - (${minutesAgo} * interval '1 minute')`;
  // #ops: a thread (Owen asks, Mia replies) and a post with an in-app link to a thread that does not exist.
  await db.insert(messages).values({ id: ops.parentId, org_id: orgId, space_id: ops.id, user_id: people.owen.id,
    content: `<p>${text.opsParent}</p>`, created_at: at(40) as any });
  await db.insert(messages).values({ id: ops.replyId, org_id: orgId, space_id: ops.id, user_id: people.mia.id, parent_id: ops.parentId,
    content: `<p>${text.opsReply}</p>`, created_at: at(35) as any });
  await db.insert(messages).values({ id: ops.linkMessageId, org_id: orgId, space_id: ops.id, user_id: people.owen.id,
    content: `<p>The checklist moved. Here is the <a href="/chat?space=${ops.id}&amp;thread=${missingThreadId}">${text.opsLinkLabel}</a>.</p>`,
    created_at: at(30) as any });
  // #design: Owen asks, Mia replies. Owen's second reply is posted by the browser script.
  await db.insert(messages).values({ id: design.parentId, org_id: orgId, space_id: design.id, user_id: people.owen.id,
    content: `<p>${text.designParent}</p>`, created_at: at(25) as any });
  await db.insert(messages).values({ id: design.replyId, org_id: orgId, space_id: design.id, user_id: people.mia.id, parent_id: design.parentId,
    content: `<p>${text.designReply}</p>`, created_at: at(20) as any });

  await writeFile(output, JSON.stringify({
    orgId, password, ops, design, missingThreadId, text,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email }])),
  }, null, 2));
  console.log('Synthetic thread-deeplink evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
