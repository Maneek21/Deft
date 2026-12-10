/**
 * Seeds two copies of a made-up workspace, "Cedar Press", for the agent
 * knowledge page visibility browser evidence
 * (scripts/agent-wiki-write-visibility-evidence.mjs). One copy is used by the
 * 1280×800 light journey and one by the 390×844 dark journey, so each starts
 * from the same fresh state without restarting the servers. Every name,
 * address and password here is invented; no real workspace is used.
 *
 * Each copy holds:
 * - Nora Patel (owner) and Sam Rivera (member), onboarding completed;
 * - #general (public, both members) and #editorial-board (private, Nora only);
 * - four knowledge pages at version 1 with no links: two company pages, Nora's
 *   personal page and a page of #editorial-board;
 * - four pending wiki_write approvals requested by Sam, stored the way a real
 *   proposal is stored (the page target frozen by wikiProposalTargetValues)
 *   and raised in Sam's Inbox by syncApprovalToAttention, as real proposals
 *   are. Cards B, C and D name pages Sam may not see, as a proposal queued
 *   before the proposal-time page check would.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import {
  agentActions,
  onboardingState,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
  wikiPages,
} from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { wikiProposalTargetValues } from '../../src/lib/wiki-proposal-target.js';
import { syncApprovalToAttention } from '../../src/lib/attention.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_WIKI_VISIBILITY_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_WIKI_VISIBILITY_EVIDENCE_FIXTURE is required');

const PASSWORD = 'cedar-press-demo-only';

const PAGES = {
  styleGuide: {
    slug: 'style-guide',
    scope: 'org' as const,
    type: 'procedure' as const,
    title: 'House Style Guide',
    summary: 'Typography and margins for Cedar Press titles',
    content: 'Cedar Press typography: set body text in a 10.5 pt serif with 13 pt leading. Margins: 18 mm inner, 15 mm outer, 20 mm top and bottom.',
  },
  printSchedule: {
    slug: 'print-schedule',
    scope: 'org' as const,
    type: 'procedure' as const,
    title: 'Autumn Print Schedule',
    summary: 'Proof dates for the autumn list',
    content: 'First proofs due 2 September, second proofs due 23 September, files to the printer by 7 October.',
  },
  noraNotes: {
    slug: 'nora-reading-notes',
    scope: 'user' as const,
    type: 'concept' as const,
    title: 'Nora Reading Notes',
    summary: 'Personal reading notes',
    content: 'Private manuscript feedback for Q4 review.',
  },
  editorialCalendar: {
    slug: 'editorial-calendar',
    scope: 'space' as const,
    type: 'procedure' as const,
    title: 'Editorial Board Calendar',
    summary: 'Upcoming acquisitions for the board',
    content: 'Board-only slate of upcoming acquisitions.',
  },
};

const CARDS = {
  A: {
    label: 'Card A: update a company page and link a company page',
    params: {
      slug: 'style-guide',
      title: 'House Style Guide',
      type: 'procedure',
      content: 'Updated Cedar Press typography, margins, and footnote guidelines for autumn titles.',
      summary: 'Add footnote guidelines for autumn titles',
      related_slugs: ['print-schedule'],
    },
    expected: 'approved',
  },
  B: {
    label: "Card B: another member's personal page",
    params: {
      slug: 'nora-reading-notes',
      title: 'Nora Reading Notes',
      type: 'concept',
      content: 'Attempted update to Nora personal reading notes.',
      summary: 'Edit reading notes',
    },
    expected: 'Wiki page "nora-reading-notes" not found',
  },
  C: {
    label: 'Card C: a page of a private channel Sam is not in',
    params: {
      slug: 'editorial-calendar',
      title: 'Editorial Board Calendar',
      type: 'procedure',
      content: 'Attempted update to editorial board calendar.',
      summary: 'Edit editorial calendar',
    },
    expected: 'Wiki page "editorial-calendar" not found',
  },
  D: {
    label: 'Card D: a company page with a link to a private channel page',
    params: {
      slug: 'style-guide',
      title: 'House Style Guide',
      type: 'procedure',
      content: 'Second update trying to attach an unshared channel page.',
      summary: 'Attach editorial calendar link',
      related_slugs: ['editorial-calendar'],
    },
    expected: 'Wiki page "editorial-calendar" not found',
  },
} as const;

async function seedCopy(variant: 'desktop' | 'mobile', passwordHash: string) {
  const orgId = randomUUID();
  const noraId = randomUUID();
  const samId = randomUUID();
  const generalId = randomUUID();
  const boardId = randomUUID();
  const people = {
    nora: { id: noraId, name: 'Nora Patel', email: `nora-${variant}@cedar-press.example`, role: 'owner' as const },
    sam: { id: samId, name: 'Sam Rivera', email: `sam-${variant}@cedar-press.example`, role: 'member' as const },
  };

  await db.insert(orgs).values({ id: orgId, name: 'Cedar Press', slug: `cedar-press-${variant}` });
  await db.insert(users).values([
    { id: noraId, name: people.nora.name, email: people.nora.email, kind: 'human', password_hash: passwordHash, email_verified: true },
    { id: samId, name: people.sam.name, email: people.sam.email, kind: 'human', password_hash: passwordHash, email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: noraId, role: 'owner' },
    { org_id: orgId, user_id: samId, role: 'member' },
  ]);
  await db.insert(onboardingState).values([
    { user_id: noraId, org_created: true, profile_set: true, completed: true },
    { user_id: samId, profile_set: true, completed: true },
  ]);

  await db.insert(spaces).values([
    { id: generalId, org_id: orgId, name: 'general', type: 'public', is_default: true, created_by: noraId },
    { id: boardId, org_id: orgId, name: 'editorial-board', type: 'private', created_by: noraId },
  ]);
  await db.insert(spaceMembers).values([
    { space_id: generalId, user_id: noraId },
    { space_id: generalId, user_id: samId },
    { space_id: boardId, user_id: noraId },
  ]);

  const pageIds = {
    styleGuide: randomUUID(),
    printSchedule: randomUUID(),
    noraNotes: randomUUID(),
    editorialCalendar: randomUUID(),
  };
  await db.insert(wikiPages).values([
    { id: pageIds.styleGuide, org_id: orgId, ...PAGES.styleGuide, user_id: noraId, origin_user_id: noraId, version: 1 },
    { id: pageIds.printSchedule, org_id: orgId, ...PAGES.printSchedule, user_id: noraId, origin_user_id: noraId, version: 1 },
    { id: pageIds.noraNotes, org_id: orgId, ...PAGES.noraNotes, user_id: noraId, origin_user_id: noraId, version: 1 },
    {
      id: pageIds.editorialCalendar, org_id: orgId, ...PAGES.editorialCalendar,
      user_id: noraId, origin_user_id: noraId, space_id: boardId, origin_space_id: boardId, version: 1,
    },
  ]);

  // Sam's four pending proposals, oldest first so the Inbox lists A, B, C, D
  // in a stable order. Each row is stored as a real proposal is stored: the
  // page target Sam may write is frozen into before_state at proposal time.
  const actions: Record<string, { id: string; label: string; slug: string; related_slugs: string[]; expected: string; params: Record<string, unknown> }> = {};
  const base = Date.now() - 10 * 60 * 1000;
  let index = 0;
  for (const [key, card] of Object.entries(CARDS)) {
    const params = { ...card.params } as Record<string, unknown>;
    const frozen = await wikiProposalTargetValues('wiki_write', params, orgId, samId);
    const createdAt = new Date(base + index * 60 * 1000);
    index += 1;
    const [row] = await db.insert(agentActions).values({
      org_id: orgId,
      user_id: samId,
      source: 'native',
      action: 'wiki_write',
      params,
      approval_tier: 'quick',
      approval_status: 'pending',
      ...frozen,
      created_at: createdAt,
      updated_at: createdAt,
    }).returning();
    if (!row) throw new Error(`Could not store ${card.label}`);
    const raised = await syncApprovalToAttention(row, { deliver: false });
    if (!raised.some((item) => item?.user_id === samId)) throw new Error(`${card.label} was not raised in Sam's Inbox`);
    actions[key] = {
      id: row.id,
      label: card.label,
      slug: card.params.slug,
      related_slugs: 'related_slugs' in card.params ? [...card.params.related_slugs] : [],
      expected: card.expected,
      params,
    };
  }

  return {
    variant,
    orgId,
    orgName: 'Cedar Press',
    orgSlug: `cedar-press-${variant}`,
    people,
    spaces: { general: { id: generalId, name: 'general' }, editorialBoard: { id: boardId, name: 'editorial-board' } },
    pages: Object.fromEntries(Object.entries(PAGES).map(([key, page]) => [key, {
      id: pageIds[key as keyof typeof pageIds],
      slug: page.slug,
      scope: page.scope,
      title: page.title,
      initialContent: page.content,
      initialVersion: 1,
      initialLinks: 0,
    }])),
    actions,
    expected: {
      styleGuide: { version: 2, content: CARDS.A.params.content, links: ['print-schedule'] },
      samListIncludes: ['style-guide', 'print-schedule'],
      samListExcludes: ['nora-reading-notes', 'editorial-calendar'],
      noraNotes: { version: 1, content: PAGES.noraNotes.content, links: 0 },
      editorialCalendar: { version: 1, content: PAGES.editorialCalendar.content, links: 0 },
    },
  };
}

let exitCode = 0;
try {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const desktop = await seedCopy('desktop', passwordHash);
  const mobile = await seedCopy('mobile', passwordHash);
  await writeFile(output, JSON.stringify({ password: PASSWORD, copies: { desktop, mobile } }, null, 2));
  console.log('Made-up Cedar Press workspaces (desktop and mobile copies) saved for the knowledge page visibility evidence; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb();
}
// Imported API modules may hold timers open; end the seed explicitly.
process.exit(exitCode);
