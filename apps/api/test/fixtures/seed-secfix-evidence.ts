// Evidence fixture for lane SECFIX (#713, scripts/secfix-browser-evidence.mjs).
// Made-up people and one made-up company only, in a disposable CI database:
// "Marlow Finch Studio": Odette Marsh (owner), Anton Quill (admin), Mira Lowe
// and Tobin Ash (members), Greta Wren (guest) and the agent Scout.
//
// - The chat "Studio floor" holds Odette, Mira, Tobin and Greta (not Anton),
//   and one message of Odette's that mentions Anton, Mira and a task. Mira and
//   Greta each have the notice the message route stores for a mention: its
//   body is the first 200 characters of the message, tokens and all.
// - Four note_to_wiki cards, each queued through the product's own direct
//   path (executeActionDirect), which must refuse to run and store a card:
//   1. Odette's own document, with the title the chat path keeps for her;
//   2. Tobin's own document, from a run with nobody approving (no title);
//   3. Scout's document that Anton can open (shared with him);
//   4. Scout's document that neither Anton nor Odette can open.
//   Nothing live makes cards 3 and 4 today; they stand for a card whose
//   requester is not an active person. Test fixture only.
// Writes the ids and the shared password to DEFT_SECFIX_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_SECFIX_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_SECFIX_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const { executeActionDirect } = await import('../../src/lib/agent-actions.js');
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const people = {
    odette: { id: randomUUID(), name: 'Odette Marsh', email: `odette.marsh-${tag}@example.test`, role: 'owner', kind: 'human' },
    anton: { id: randomUUID(), name: 'Anton Quill', email: `anton.quill-${tag}@example.test`, role: 'admin', kind: 'human' },
    mira: { id: randomUUID(), name: 'Mira Lowe', email: `mira.lowe-${tag}@example.test`, role: 'member', kind: 'human' },
    tobin: { id: randomUUID(), name: 'Tobin Ash', email: `tobin.ash-${tag}@example.test`, role: 'member', kind: 'human' },
    greta: { id: randomUUID(), name: 'Greta Wren', email: `greta.wren-${tag}@example.test`, role: 'guest', kind: 'human' },
    scout: { id: randomUUID(), name: 'Scout', email: `scout-${tag}@example.test`, role: 'member', kind: 'agent' },
  } as const;
  const password = 'secfix-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const scoutEmployeeId = randomUUID();

  await db.insert(orgs).values({ id: orgId, name: 'Marlow Finch Studio', slug: `marlow-finch-${tag}`, settings: { onboarding_completed: true } });
  for (const person of Object.values(people)) {
    const agent = person.kind === 'agent';
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, agent_employee_id, password_hash, email_verified)
      VALUES (${person.id}, ${person.email}, ${person.name}, ${person.kind}, ${agent}, ${agent ? scoutEmployeeId : null}, ${agent ? null : hash}, true)`);
  }
  await db.insert(orgMembers).values(Object.values(people).map((p) => ({ org_id: orgId, user_id: p.id, role: p.role })));
  await db.insert(onboardingState).values(Object.values(people).filter((p) => p.kind === 'human').map((p) => ({ user_id: p.id, completed: true })));
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
    VALUES (${scoutEmployeeId}, ${orgId}, ${people.scout.id}, 'Scout', ${`scout-${tag}`}, 'custom', 'Made-up agent for evidence.', 'conservative', true, true, 'custom_mcp', ${people.odette.id})`);

  // The chat: Anton is not in it, so the guest shares no chat with him.
  const spaceId = randomUUID();
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${spaceId}, ${orgId}, 'Studio floor', 'public', ${people.odette.id})`);
  for (const member of [people.odette, people.mira, people.tobin, people.greta]) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${spaceId}, ${member.id})`);
  }

  // A task the members see and the guest does not.
  const projectId = randomUUID();
  const taskId = randomUUID();
  await db.execute(sql`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES (${projectId}, ${orgId}, 'Studio move', 'STU', ${people.anton.id})`);
  await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES (${taskId}, ${orgId}, ${projectId}, 1, 'Renew the studio lease', 'todo', 'p2', ${people.anton.id})`);

  // The message, and the notice the message route stores for each person it mentions or tells.
  const messageId = randomUUID();
  const content = `Ping [[deft:person:${people.anton.id}]] and [[deft:person:${people.mira.id}]] about [[deft:task:${taskId}]] before Friday.`;
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (${messageId}, ${orgId}, ${spaceId}, ${people.odette.id}, ${content})`);
  for (const reader of [people.mira, people.greta]) {
    await db.execute(sql`INSERT INTO notifications (id, org_id, user_id, type, title, body, link)
      VALUES (${randomUUID()}, ${orgId}, ${reader.id}, 'mention', 'Odette Marsh mentioned you', ${content.slice(0, 200)},
        ${`/chat?space=${spaceId}&message=${messageId}`})`);
  }

  // Drives and documents.
  const workspaceDriveId = randomUUID();
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, system_key, default_role, created_by)
    VALUES (${workspaceDriveId}, ${orgId}, 'Workspace', 'open', 'workspace', 'edit', ${people.odette.id})`);
  const ownDrive = async (owner: { id: string }, name: string, kind: 'personal' | 'private') => {
    const id = randomUUID();
    await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by)
      VALUES (${id}, ${orgId}, ${name}, ${kind}, ${kind === 'personal' ? owner.id : null}, ${owner.id})`);
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role, added_by)
      VALUES (${randomUUID()}, ${orgId}, ${id}, 'user', ${owner.id}, 'full', ${owner.id})`);
    return id;
  };
  const document = async (driveId: string, author: { id: string }, title: string, text: string) => {
    const id = randomUUID();
    const json = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, size_bytes, created_by)
      VALUES (${id}, ${orgId}, ${driveId}, ${title}, ${json}::jsonb, ${text}, ${Buffer.byteLength(json)}, ${author.id})`);
    return id;
  };
  const odetteDrive = await ownDrive(people.odette, 'My drive', 'personal');
  const tobinDrive = await ownDrive(people.tobin, 'My drive', 'personal');
  const scoutDrive = await ownDrive(people.scout, 'Scout working files', 'private');
  const titles = {
    own: 'Studio lease terms 2027',
    direct: 'Workshop running notes',
    openable: 'Supplier shortlist',
    hidden: 'Pay bands draft',
  };
  const docs = {
    own: await document(odetteDrive, people.odette, titles.own, 'The lease runs to March 2027. Renewal notice is due ninety days before it ends.'),
    direct: await document(tobinDrive, people.tobin, titles.direct, 'Bring the long table. Order clay by Tuesday.'),
    openable: await document(scoutDrive, people.scout, titles.openable, 'Three made-up suppliers: Larkspur Timber, Quarry Yard Glass, Fennel and Rye Print.'),
    hidden: await document(scoutDrive, people.scout, titles.hidden, 'Made-up pay bands, not for the whole workspace.'),
  };
  const share = (documentId: string, userId: string, role: 'view' | 'edit') => db.execute(sql`INSERT INTO document_shares
    (id, org_id, document_id, principal_type, principal_id, role, shared_by)
    VALUES (${randomUUID()}, ${orgId}, ${documentId}, 'user', ${userId}, ${role}, ${people.odette.id})`);
  // Scout can open both of its documents; Anton can open one of them.
  await share(docs.openable, people.scout.id, 'edit');
  await share(docs.hidden, people.scout.id, 'edit');
  await share(docs.openable, people.anton.id, 'view');

  // Every card goes through the direct path, which must refuse to run it and queue it for a full review.
  const queue = async (label: string, userId: string, params: Record<string, unknown>, options: { source: string; agentEmployeeId?: string }) => {
    const queued: { success?: boolean; requiresApproval?: boolean; approvalTier?: string; actionId?: string } =
      await executeActionDirect('note_to_wiki', params, orgId, userId, null, 'auto', options);
    const direct = { success: queued.success ?? null, requiresApproval: queued.requiresApproval ?? null, approvalTier: queued.approvalTier ?? null };
    if (queued.success !== false || queued.requiresApproval !== true || queued.approvalTier !== 'full' || !queued.actionId) {
      throw new Error(`the direct path did not queue ${label}: ${JSON.stringify(direct)}`);
    }
    return { actionId: queued.actionId, direct };
  };
  const cards = {
    // The chat path keeps the document's title beside the params for the requester's card.
    own: await queue('own', people.odette.id, { note_id: docs.own, type: 'procedure', resolved_note_title: titles.own }, { source: 'chat' }),
    direct: await queue('direct', people.tobin.id, { note_id: docs.direct, type: 'fact' }, { source: 'background' }),
    openable: await queue('openable', people.scout.id, { note_id: docs.openable, type: 'resource' }, { source: 'background', agentEmployeeId: scoutEmployeeId }),
    hidden: await queue('hidden', people.scout.id, { note_id: docs.hidden, type: 'decision' }, { source: 'background', agentEmployeeId: scoutEmployeeId }),
  };
  const published = await db.execute(sql`SELECT count(*)::int AS count FROM wiki_pages WHERE org_id = ${orgId}`);
  const pagesAfterDirectRuns = Number((published.rows[0] as { count: number }).count);

  await writeFile(output, JSON.stringify({
    orgId, spaceId, messageId, taskId, taskLabel: 'STU-1 · Renew the studio lease', password, titles, docs, cards, pagesAfterDirectRuns,
    people: Object.fromEntries(Object.entries(people).map(([key, p]) => [key, { id: p.id, name: p.name, email: p.email, role: p.role }])),
  }, null, 2));
  console.log('Synthetic SECFIX evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
// The action library may leave timers running; the fixture is written, so stop here.
process.exit(exitCode);
