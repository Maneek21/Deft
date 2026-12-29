import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, inArray } from 'drizzle-orm';
import {
  agentActions,
  agentEmployees,
  actionReceipts,
  db,
  messageClassifications,
  messages,
  orgMembers,
  orgs,
  projects,
  projectSpaces,
  spaceMembers,
  spaces,
  users,
  wikiCitations,
  wikiOpsLog,
  wikiPages,
  workIntents,
} from '@deft/db';

const RUN_ID = crypto.randomUUID().slice(0, 8);
const ORG_ID = `chat-batch-org-${RUN_ID}`;
const USER_ID = `chat-batch-user-${RUN_ID}`;
const USER_TWO_ID = `chat-batch-user-two-${RUN_ID}`;
const HOOK_SENDER_ID = `chat-batch-hook-${RUN_ID}`;
const PROJECT_ID = `chat-batch-project-${RUN_ID}`;
const BASE_TIME = Date.now() - 12 * 60 * 1000;
let handleChatKnowledgeBatch: (job: any) => Promise<void>;

async function createSpace(name: string): Promise<string> {
  const id = `chat-batch-space-${name}-${crypto.randomUUID()}`;
  await db.insert(spaces).values({
    id,
    org_id: ORG_ID,
    name,
    type: 'public',
    created_by: USER_ID,
  });
  await db.insert(spaceMembers).values([
    {
      id: crypto.randomUUID(),
      space_id: id,
      user_id: USER_ID,
    },
    {
      id: crypto.randomUUID(),
      space_id: id,
      user_id: USER_TWO_ID,
    },
  ]);
  await db.insert(projectSpaces).values({
    id: crypto.randomUUID(),
    project_id: PROJECT_ID,
    space_id: id,
  });
  return id;
}

async function seedMessage(
  spaceId: string,
  content: string,
  offsetSeconds: number,
  userId = USER_ID,
  classification?: {
    intent?: string;
    confidence?: number;
    agentMentioned?: boolean;
    facts?: string[];
    decision?: string | null;
  },
): Promise<string> {
  const id = `chat-batch-msg-${crypto.randomUUID()}`;
  const createdAt = new Date(BASE_TIME + offsetSeconds * 1000);
  await db.insert(messages).values({
    id,
    org_id: ORG_ID,
    space_id: spaceId,
    user_id: userId,
    content,
    created_at: createdAt,
    updated_at: createdAt,
  });
  if (classification) {
    await db.insert(messageClassifications).values({
      org_id: ORG_ID,
      message_id: id,
      intent: classification.intent ?? 'discussion',
      confidence: classification.confidence ?? 0.8,
      agent_mentioned: classification.agentMentioned ?? false,
      blocked: false,
      task_references: [],
      entities: {},
      memorable_facts: classification.facts ?? [],
      decision: classification.decision ?? null,
      created_at: createdAt,
    });
  }
  return id;
}

async function runBatch(spaceId: string) {
  await handleChatKnowledgeBatch({
    name: 'chat-knowledge-batch',
    data: {
      orgId: ORG_ID,
      spaceId,
      lookbackMs: 60 * 60 * 1000,
      quietMs: 0,
    },
  } as any);
}

async function intentsForMessages(messageIds: string[]) {
  if (messageIds.length === 0) return [];
  return db
    .select({
      id: workIntents.id,
      source_message_id: workIntents.source_message_id,
      kind: workIntents.kind,
      proposed_action: workIntents.proposed_action,
      proposed_params: workIntents.proposed_params,
      metadata: workIntents.metadata,
    })
    .from(workIntents)
    .where(and(
      eq(workIntents.org_id, ORG_ID),
      inArray(workIntents.source_message_id, messageIds),
    ));
}

before(async () => {
  process.env.ANTHROPIC_API_KEY = '';
  process.env.OPENAI_API_KEY = '';
  process.env.OPENROUTER_API_KEY = '';
  process.env.OLLAMA_URL = '';
  ({ handleChatKnowledgeBatch } = await import('../src/workers/handlers/chat-knowledge-batch.js'));

  await db.insert(orgs).values({
    id: ORG_ID,
    name: 'Chat Knowledge Batch Test Org',
    slug: ORG_ID,
  });
  await db.insert(users).values([
    // An incoming channel webhook's sender (167 HOOKS): a system user.
    { id: HOOK_SENDER_ID, name: 'Release Radar', kind: 'system', is_agent: false, email: null, password_hash: null },
    {
      id: USER_ID,
      email: `${USER_ID}@test.local`,
      name: 'Diego Batch',
    },
    {
      id: USER_TWO_ID,
      email: `${USER_TWO_ID}@test.local`,
      name: 'Maya Batch',
    },
  ]);
  await db.insert(orgMembers).values([
    {
      id: crypto.randomUUID(),
      org_id: ORG_ID,
      user_id: USER_ID,
      role: 'admin',
    },
    {
      id: crypto.randomUUID(),
      org_id: ORG_ID,
      user_id: USER_TWO_ID,
      role: 'member',
    },
  ]);
  await db.insert(projects).values({
    id: PROJECT_ID,
    org_id: ORG_ID,
    name: 'Chat Batch Launch',
    prefix: `CB${RUN_ID.toUpperCase().slice(0, 5)}`,
    lead_id: USER_ID,
  });
});

after(async () => {
  await db.delete(actionReceipts).where(eq(actionReceipts.org_id, ORG_ID));
  await db.delete(agentActions).where(eq(agentActions.org_id, ORG_ID));
  await db.delete(workIntents).where(eq(workIntents.org_id, ORG_ID));
  await db.delete(agentEmployees).where(eq(agentEmployees.org_id, ORG_ID));
  await db.delete(wikiOpsLog).where(eq(wikiOpsLog.org_id, ORG_ID));
  await db.delete(wikiCitations).where(eq(wikiCitations.org_id, ORG_ID));
  await db.delete(wikiPages).where(eq(wikiPages.org_id, ORG_ID));
  await db.delete(messageClassifications).where(eq(messageClassifications.org_id, ORG_ID));
  await db.delete(messages).where(eq(messages.org_id, ORG_ID));
  await db.delete(projectSpaces).where(eq(projectSpaces.project_id, PROJECT_ID));
  const testSpaces = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(eq(spaces.org_id, ORG_ID));
  for (const space of testSpaces) {
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, space.id));
  }
  await db.delete(spaces).where(eq(spaces.org_id, ORG_ID));
  await db.delete(projects).where(eq(projects.id, PROJECT_ID));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, ORG_ID));
  await db.delete(users).where(inArray(users.id, [USER_ID, USER_TWO_ID, HOOK_SENDER_ID]));
  await db.delete(orgs).where(eq(orgs.id, ORG_ID));
});

test('chat-knowledge-batch ignores social lunch debate even with fake policy language', async () => {
  const spaceId = await createSpace('batch-pizza-social');
  const messageIds = [
    await seedMessage(spaceId, 'I am opening the floor: thin crust or deep dish for lunch?', 0),
    await seedMessage(spaceId, 'Decision: pineapple is banned from the pizza policy forever.', 35, USER_TWO_ID, {
      confidence: 0.95,
      decision: 'pineapple is banned from the pizza policy forever',
      facts: ['Pineapple is banned from the pizza policy forever'],
    }),
    await seedMessage(spaceId, 'Counterpoint, mushroom people have been silenced for too long.', 70),
    await seedMessage(spaceId, 'Fine, two pies. One spicy, one boring. This is not company memory.', 105, USER_TWO_ID),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.equal(intents.length, 0, 'social lunch debate must not create wiki work intents');
  const actions = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, ORG_ID),
      inArray(agentActions.message_id, messageIds),
    ));
  assert.equal(actions.length, 0, 'social lunch debate must not queue actions');
});

test('chat-knowledge-batch captures a settled durable launch decision', async () => {
  const spaceId = await createSpace('batch-launch-decision');
  const messageIds = [
    await seedMessage(spaceId, 'For the Sun Gold launch, the buyer copy is ready but QA still needs label signoff.', 0),
    await seedMessage(spaceId, 'Maya can own the label signoff before the cold-chain review.', 45, USER_TWO_ID),
    await seedMessage(spaceId, 'Decision: Sun Gold trial shipments only go out after cold-chain QA confirms labels, and Maya owns buyer confirmation.', 90, USER_ID, {
      confidence: 0.96,
      decision: 'Sun Gold trial shipments only go out after cold-chain QA confirms labels, and Maya owns buyer confirmation',
    }),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.equal(intents.length, 1, 'durable decision should create one knowledge intent');
  assert.equal(intents[0]?.kind, 'decision_candidate');
  assert.equal(intents[0]?.proposed_action, 'wiki_create');
  assert.equal((intents[0]?.metadata as Record<string, unknown>).episode_capture, true);
});

for (const [name, directive] of [['straight', "Please don't save this, we are still talking."], ['curly', 'Please don’t save this, we are still talking.']] as const) {
  test(`chat-knowledge-batch leaves out a discussion that ends with "don't save this" (${name} apostrophe)`, async () => {
    const spaceId = await createSpace(`batch-opted-out-${name}`);
    const messageIds = [
      await seedMessage(spaceId, 'For the Moon Gold launch, the buyer copy is ready but QA still needs label signoff.', 0),
      await seedMessage(spaceId, 'Decision: Moon Gold trial shipments only go out after cold-chain QA confirms labels, and Maya owns buyer confirmation.', 45, USER_ID, {
        confidence: 0.96,
        decision: 'Moon Gold trial shipments only go out after cold-chain QA confirms labels, and Maya owns buyer confirmation',
      }),
      await seedMessage(spaceId, directive, 90, USER_TWO_ID),
    ];
    await runBatch(spaceId);
    assert.equal((await intentsForMessages(messageIds)).length, 0);
  });
}

test('chat-knowledge-batch does not turn blocker discussion into passive wiki or task work', async () => {
  const spaceId = await createSpace('batch-blocker');
  const messageIds = [
    await seedMessage(spaceId, 'I am blocked on the label proof because the QA sheet still has two missing crate checks.', 0),
    await seedMessage(spaceId, 'Can someone check whether Diego or Maya owns the crate checks?', 40, USER_TWO_ID),
    await seedMessage(spaceId, 'Let us wait until the handoff is clear before opening another task.', 80),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.equal(intents.length, 0, 'blocker discussion should wait for Defty/task flow, not passive wiki');
});

test('chat-knowledge-batch skips passive wiki when a resolution is immediately handed to Defty', async () => {
  const spaceId = await createSpace('batch-defty-task');
  const messageIds = [
    await seedMessage(spaceId, 'The label QA handoff is messy. Diego thinks ops owns it, Maya thinks marketing owns it.', 0),
    await seedMessage(spaceId, 'Resolution: Maya owns label copy, Diego owns cold-chain QA, and Lina checks final crates.', 45, USER_TWO_ID),
    await seedMessage(spaceId, '@defty create a task from this discussion with the owners and next checks.', 90, USER_ID, {
      confidence: 0.98,
      agentMentioned: true,
    }),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.equal(intents.length, 0, 'Defty-invoked task episodes should not also become passive wiki');
});

test('chat-knowledge-batch prefers updating related wiki over creating duplicate wiki pages', async () => {
  const spaceId = await createSpace('batch-related-update');
  const slug = `brightmart-delivery-window-${RUN_ID}`;
  await db.insert(wikiPages).values({
    id: `chat-batch-wiki-${crypto.randomUUID()}`,
    org_id: ORG_ID,
    scope: 'org',
    type: 'decision',
    title: 'BrightMart delivery window stays Friday',
    slug,
    summary: 'BrightMart delivery window stays Friday.',
    content: 'Decision: BrightMart delivery window stays Friday.',
    confidence: 0.9,
  });

  const messageIds = [
    await seedMessage(spaceId, 'BrightMart asked whether the delivery window is moving because the east route is tight.', 0),
    await seedMessage(spaceId, 'Decision: BrightMart delivery window stays Friday, and Maya owns buyer confirmation before the route sheet is sent.', 50, USER_TWO_ID, {
      confidence: 0.95,
      decision: 'BrightMart delivery window stays Friday, and Maya owns buyer confirmation before the route sheet is sent',
    }),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.equal(intents.length, 1, 'related durable decision should create one update intent');
  assert.equal(intents[0]?.proposed_action, 'wiki_update');
  assert.equal(((intents[0]?.proposed_params as Record<string, any>).slug), slug);
  assert.equal((intents[0]?.metadata as Record<string, unknown>).related_wiki_update, true);
});

test('the page names the message that says it as its source, not the last one of the discussion', async () => {
  const spaceId = await createSpace('batch-source');
  const messageIds = [
    await seedMessage(spaceId, 'Which paper do we take for the client menus?', 0),
    await seedMessage(spaceId, 'From now on every client menu is printed on recycled paper, that is our standard process.', 40, USER_TWO_ID),
    await seedMessage(spaceId, "Good. I'll tell the others.", 80),
  ];

  await runBatch(spaceId);

  const intents = await intentsForMessages(messageIds);
  assert.deepEqual(intents.map((intent) => intent.source_message_id), [messageIds[1]]);
});

for (const [who, scope, saved] of [['the room', 'space', 0], ['the person alone', 'user', 1]] as const) {
  test(`a decision somebody saved by hand for ${who} gets ${saved === 0 ? 'no' : 'a'} page of its own from the batch`, async () => {
    const spaceId = await createSpace(`batch-by-hand-${scope}`);
    const decision = `Decision: the ${scope === 'space' ? 'harbour' : 'mountain'} client orders are invoiced on the last Friday of the month.`;
    const messageId = await seedMessage(spaceId, decision, 0, USER_ID, { confidence: 0.95, decision: decision.slice(10) });
    const pageId = `chat-batch-wiki-${crypto.randomUUID()}`;
    await db.insert(wikiPages).values({
      id: pageId, org_id: ORG_ID, scope, type: 'decision', title: 'When we send the bill', slug: `by-hand-${scope}-${RUN_ID}`,
      summary: '', content: 'Once a month.', confidence: 1, user_id: USER_ID, ...(scope === 'space' ? { space_id: spaceId } : {}),
    });
    await db.insert(wikiCitations).values({ org_id: ORG_ID, page_id: pageId, source_type: 'message', source_id: messageId, source_space_id: spaceId, source_user_id: USER_ID });

    await runBatch(spaceId);

    assert.equal((await intentsForMessages([messageId])).length, saved);
  });
}

const BY_HAND = { decision: 'the seaside client orders are invoiced on the last Friday of the month.' };
test('a reply is no reason for a second page when the message that counts was saved by hand', async () => {
  const discussion = async (name: string) => {
    const spaceId = await createSpace(name);
    return { spaceId, first: await seedMessage(spaceId, 'We asked if we could take cards. From now on every client pays by bank transfer, that is our standard process.', 0),
      reply: await seedMessage(spaceId, "Good. I'll tell the others.", 60, USER_TWO_ID) };
  };
  const open = await discussion('batch-agreed');
  await runBatch(open.spaceId);
  assert.equal((await intentsForMessages([open.first, open.reply])).length, 1, 'worth a page while nobody saved it');

  const { spaceId, first, reply } = await discussion('batch-agreed-by-hand');
  const pageId = `chat-batch-wiki-${crypto.randomUUID()}`;
  await db.insert(wikiPages).values({
    id: pageId, org_id: ORG_ID, scope: 'space', space_id: spaceId, type: 'decision', title: 'Money', slug: `agreed-${RUN_ID}`, summary: '', content: 'No cards.', confidence: 1, user_id: USER_ID,
  });
  await db.insert(wikiCitations).values({ org_id: ORG_ID, page_id: pageId, source_type: 'message', source_id: first, source_space_id: spaceId, source_user_id: USER_ID });
  await runBatch(spaceId);
  assert.deepEqual(await intentsForMessages([first, reply]), []);
});
const DECIDED = `Decision: ${BY_HAND.decision}`;
// In everyday words, and with a word that is also said about work still to do.
const IN_PASSING = 'From this month we invoice the seaside client on the last Friday. We should tell the office today.';
const DOOR = 'Always lock the side door after ten in the evening.';
const NO_CARDS = 'The seaside client pays by bank transfer from now on, no cards.';
for (const [name, saved, second, kept] of [
  ['a second decision', DECIDED, ['Decision: the seaside client pays by bank transfer only, no cards.', { decision: 'the seaside client pays by bank transfer only, no cards.' }], /bank transfer only/],
  ['a fact in everyday words', DECIDED, [DOOR, { facts: [DOOR] }], /side door/],
  ['a fact in everyday words, in a talk about work to do,', IN_PASSING, [DOOR, { facts: [DOOR] }], /side door/],
  // Neither of the two is stored as a decision or a fact: a rule is what the page is about, a remark leaves it about the discussion.
  ['a rule', DECIDED, ['Our policy is bank transfer only for the seaside client, no cards.', {}], /bank transfer only/],
  ['a statement in a talk about work to do', IN_PASSING, [NO_CARDS, {}], /seaside client/],
  ['a statement that ends with a question', DECIDED, ['Every client pays by bank transfer from now on, that is our standard process. Okay for everyone?', {}], /standard process$/],
  ['a statement above a question', DECIDED, ['<p>Every client pays by bank transfer from now on, that is our standard process</p><p>Okay for everyone?</p>', {}], /standard process$/],
  ['a statement that asks for a nod', DECIDED, ['Every client pays by bank transfer from now on, that is our standard process, okay?', {}], /standard process$/],
  ['a question about it', DECIDED, ['Do we tell the seaside client about the new invoice day of every month?', {}], null],
  ['a question with a number in it', DECIDED, ['Did we approve the policy for the seaside client, e.g. 5.5 percent?!', {}], null],
] as const) {
  test(`${name} beside a decision that was saved by hand is ${kept ? 'kept' : 'no reason for a second page'}`, async () => {
    const spaceId = await createSpace(`batch-beside-${crypto.randomUUID().slice(0, 8)}`);
    const first = await seedMessage(spaceId, saved, 0, USER_ID, { confidence: 0.95, ...BY_HAND });
    const other = await seedMessage(spaceId, second[0], 180, USER_TWO_ID, { confidence: 0.95, ...second[1], ...('facts' in second[1] ? { facts: [...second[1].facts] } : {}) } as any);
    const pageId = `chat-batch-wiki-${crypto.randomUUID()}`;
    await db.insert(wikiPages).values({
      id: pageId, org_id: ORG_ID, scope: 'space', space_id: spaceId, type: 'decision', title: 'When the seaside client gets the bill', slug: `seaside-${crypto.randomUUID()}`,
      summary: '', content: 'Once a month.', confidence: 1, user_id: USER_ID,
    });
    await db.insert(wikiCitations).values({ org_id: ORG_ID, page_id: pageId, source_type: 'message', source_id: first, source_space_id: spaceId, source_user_id: USER_ID });

    await runBatch(spaceId);

    const intents = await intentsForMessages([first, other]);
    assert.deepEqual(intents.map((intent) => intent.source_message_id), kept ? [other] : []);
    // The page is about what is new, not about what has its page.
    if (kept) assert.match(String((intents[0]!.proposed_params as Record<string, unknown>).title), kept);
  });
}

test('a decision that comes after the first run goes into the page the first run made', async () => {
  const spaceId = await createSpace('batch-later-decision');
  const say = (decision: string, at: number, userId: string) => seedMessage(spaceId, `Decision: ${decision}`, at, userId, { confidence: 0.95, decision });
  const first = await say('the lakeside client orders are invoiced on the last Friday of the month.', 0, USER_ID);
  await runBatch(spaceId);
  const made = await db.select({ id: wikiPages.id }).from(wikiPages).innerJoin(wikiCitations, eq(wikiCitations.page_id, wikiPages.id)).where(eq(wikiCitations.source_id, first));
  assert.equal(made.length, 1);

  const second = await say('the lakeside client pays by bank transfer only, no cards.', 180, USER_TWO_ID);
  await runBatch(spaceId);
  const later = await intentsForMessages([second]);
  assert.deepEqual(later.map((intent) => intent.proposed_action), ['wiki_update']);
  assert.match(JSON.stringify(later[0]!.proposed_params), /bank transfer only/);

  // Both have their page now: a third run adds nothing, also after a word of thanks.
  await runBatch(spaceId);
  await seedMessage(spaceId, 'Thanks, that works for me.', 240, USER_ID);
  await runBatch(spaceId);
  assert.equal((await intentsForMessages([first, second])).length, 2);
});

for (const [name, words] of [
  ['a remark', 'Great, I will let the client know this afternoon.'],
  ['a word of thanks that names the decision', 'Thanks for the decision, I will tell the client.'],
  ['a rule', 'Our policy is bank transfer only for the riverside client, no cards.'],
  ['a change of it', 'Update the decision so that the riverside client orders are invoiced on the first Monday of the month.'],
] as const) {
  test(`${name} after a decision that has its page goes into that page`, async () => {
    const spaceId = await createSpace(`batch-after-${crypto.randomUUID().slice(0, 8)}`);
    const first = await seedMessage(spaceId, 'Decision: the riverside client orders are invoiced on the last Friday of the month.', 0, USER_ID,
      { confidence: 0.95, decision: 'the riverside client orders are invoiced on the last Friday of the month.' });
    await runBatch(spaceId);
    const after = await seedMessage(spaceId, words, 120, USER_TWO_ID, { confidence: 0.7 });
    await runBatch(spaceId);
    assert.deepEqual((await intentsForMessages([after])).map((intent) => intent.proposed_action), ['wiki_update']);
    const pages = await db.selectDistinct({ id: wikiPages.id }).from(wikiPages).innerJoin(wikiCitations, eq(wikiCitations.page_id, wikiPages.id)).where(inArray(wikiCitations.source_id, [first, after]));
    assert.equal(pages.length, 1);
  });
}

test('chat-knowledge-batch never captures an incoming webhook post; the same words from a person are captured', async () => {
  // Its own wording: the launch-decision test above already captured the Sun Gold one in this workspace.
  const decision = 'Decision: Juniper crate returns only ship after dock QA confirms the seals, and Maya owns the carrier booking.';
  const classification = { confidence: 0.96, decision: decision.slice('Decision: '.length, -1) };
  const hookSpace = await createSpace('batch-hook-decision');
  const hookIds = [
    await seedMessage(hookSpace, 'For the Juniper crate returns, the carrier is ready but dock QA still needs seal signoff.', 0, HOOK_SENDER_ID),
    await seedMessage(hookSpace, decision, 90, HOOK_SENDER_ID, classification),
  ];
  await db.update(messages).set({ metadata: { channel_hook: { hook_id: 'hook-1', name: 'Release Radar' } } })
    .where(inArray(messages.id, hookIds));
  await runBatch(hookSpace);
  assert.equal((await intentsForMessages(hookIds)).length, 0, 'a webhook post is outside content: no passive capture');

  // Positive control: the same conversation from people is captured.
  const peopleSpace = await createSpace('batch-hook-decision-control');
  const peopleIds = [
    await seedMessage(peopleSpace, 'For the Juniper crate returns, the carrier is ready but dock QA still needs seal signoff.', 0),
    await seedMessage(peopleSpace, 'Maya can own the carrier booking before the dock review.', 45, USER_TWO_ID),
    await seedMessage(peopleSpace, decision, 90, USER_ID, classification),
  ];
  await runBatch(peopleSpace);
  assert.equal((await intentsForMessages(peopleIds)).length, 1, 'control: people\'s decision is captured');
});
