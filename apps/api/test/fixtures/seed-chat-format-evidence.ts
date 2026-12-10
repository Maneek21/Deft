// Seed for the chat message formatting evidence pack (#798). Runs on CI only, against a disposable database. Every
// person and company here is made up.
//
// One workspace, Lantern Bakery Co, with Nisha Rao (owner), Priya Shah and Tomas Berg (members), and one channel,
// #kitchen-notes, holding ordinary formatted messages (bold, a list, a link, a mention, a code block) and one thread,
// plus a document, "Spring menu", in the workspace drive, mentioned from the channel and the thread both as the
// editor writes it (HTML with a reference span) and as an agent writes it (plain markdown with a reference token).
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, spaces, spaceMembers, messages } from '@deft/db/schema';
import { drives, documents } from '@deft/db/documents';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'chat-format-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const owner = person('Nisha Rao', 'nisha');
  const priya = person('Priya Shah', 'priya');
  const tomas = person('Tomas Berg', 'tomas');
  const people = [owner, priya, tomas];

  await db.insert(orgs).values({ id: orgId, name: 'Lantern Bakery Co', slug: `lantern-bakery-${orgId}`, settings: { onboarding_completed: true } });
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner.id, role: 'owner' },
    { org_id: orgId, user_id: priya.id, role: 'member' },
    { org_id: orgId, user_id: tomas.id, role: 'member' },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'kitchen-notes', type: 'public', created_by: owner.id });
  await db.insert(spaceMembers).values(people.map((p) => ({ space_id: spaceId, user_id: p.id })));

  // Most messages are plain markdown text, as an agent or an integration posts it, so they are formatted by
  // NativeMentionMarkdown in the channel and in the thread. The two document mentions come in both forms: the
  // editor's HTML reference span, and an agent's [[deft:document:...]] token in plain markdown.
  const start = Date.now() - 60 * 60_000;
  let minute = 0;
  const message = (author: { id: string }, content: string, parentId: string | null = null) => {
    minute += 2;
    const at = new Date(start + minute * 60_000);
    return { id: randomUUID(), org_id: orgId, space_id: spaceId, user_id: author.id, content, parent_id: parentId, created_at: at, updated_at: at };
  };
  const channel = [
    message(owner, 'Morning all. **Ovens are on at 5:00** and the first bake is sourdough.'),
    message(priya, 'Prep list for today:\n\n- Proof the rye\n- Laminate the croissant dough\n- Label the allergen tubs'),
    message(tomas, 'The new supplier sent their [spring flour price list](https://example.com/flour-prices).'),
    message(owner, `Thanks <@${priya.id}|Priya Shah>, can you check the proofing temperature before 6?`),
    message(priya, 'Oven settings we agreed:\n\n```\ndeck oven    230C  steam 12s\nconvection   190C  fan 2\n```'),
  ];
  // A document everyone in the workspace can open (the workspace drive is open, default role edit).
  const driveId = randomUUID();
  await db.insert(drives).values({ id: driveId, org_id: orgId, name: 'Workspace', kind: 'open', system_key: 'workspace', default_role: 'edit', created_by: owner.id });
  const documentId = randomUUID();
  const menu = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Sourdough, rye, croissants.' }] }] };
  await db.insert(documents).values({
    id: documentId, org_id: orgId, drive_id: driveId, title: 'Spring menu', content_json: menu,
    content_text: 'Sourdough, rye, croissants.', size_bytes: JSON.stringify(menu).length, created_by: owner.id,
  });
  const docSpan = `<span data-deft-ref-kind="document" data-deft-ref-id="${documentId}">@Document</span>`;
  const docToken = `[[deft:document:${documentId}]]`;
  channel.push(
    message(owner, `<p>The draft is in ${docSpan}, please add notes by Friday.</p>`),
    message(tomas, `Agent summary: prices are updated in ${docToken} for review.`),
  );

  const parent = channel[1]!;
  const thread = [
    message(tomas, 'Rye is **proofing** now, about 40 minutes left.', parent.id),
    message(owner, 'Great. Notes for tomorrow:\n\n- Order more `rye flour`\n- Check the [cleaning rota](https://example.com/cleaning-rota)', parent.id),
    message(priya, `Done, <@${owner.id}|Nisha Rao>. The croissant dough is in the fridge.`, parent.id),
    message(priya, `<p>Prep times are listed in ${docSpan} too.</p>`, parent.id),
    message(tomas, `Agent note: the rye line in ${docToken} is confirmed.`, parent.id),
  ];
  await db.insert(messages).values([...channel, ...thread]);

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Lantern Bakery Co', password, owner, priya, tomas, spaceId, spaceName: 'kitchen-notes', threadParentId: parent.id,
    documentId, documentTitle: 'Spring menu',
  }, null, 2));
  console.log('Synthetic chat formatting evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
