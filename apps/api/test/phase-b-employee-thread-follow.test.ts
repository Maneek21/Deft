import { beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentEmployees,
  messages,
  orgMembers,
  spaceMembers,
  spaces,
  userGroups,
  users,
} from '@deft/db/schema';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';

const ORG_ID = 'org-phase-b';
const SPACE_ID = 'space-eng';
const PARENT_ID = 'msg-root-1';
const HUMAN_ALICE_ID = 'user-alice';
const HUMAN_BOB_ID = 'user-bob';
const DEFTY_USER_ID = 'user-defty';
const STUDIO_USER_ID = 'user-studio';
const STUDIO_EMP_ID = 'emp-studio';
const QA_USER_ID = 'user-qa';
const QA_EMP_ID = 'emp-qa';
const BOT_OTHER_USER_ID = 'user-bot-other';

type MockUserRow = {
  id: string;
  name: string;
  email: string;
  kind: 'human' | 'agent' | 'system';
  is_agent: boolean;
};

type MockEmployeeRow = {
  id: string;
  user_id: string;
  is_active: boolean;
  is_deleted: boolean;
  runtime_kind: string;
  disabled_tools: string[];
  created_by?: string;
  heartbeat_overrides?: unknown;
};

type MockMessageRow = {
  id: string;
  userId: string;
  content: string;
  createdAt: Date;
  metadata?: unknown;
};

type MockDbState = {
  spaceType: 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation' | null;
  spaceMemberIds: string[];
  usersById: Map<string, MockUserRow>;
  employees: MockEmployeeRow[];
  threadMessages: MockMessageRow[];
  groupHandles: string[];
  enqueuedJobs: Array<{ queue: string; name: string; data: unknown; opts: unknown }>;
};

const state: MockDbState = {
  spaceType: 'public',
  spaceMemberIds: [],
  usersById: new Map(),
  employees: [],
  threadMessages: [],
  groupHandles: [],
  enqueuedJobs: [],
};

function resetState() {
  state.spaceType = 'public';
  state.spaceMemberIds = [HUMAN_ALICE_ID, HUMAN_BOB_ID, STUDIO_USER_ID, QA_USER_ID];
  state.usersById = new Map<string, MockUserRow>([
    [HUMAN_ALICE_ID, { id: HUMAN_ALICE_ID, name: 'Alice Chen', email: 'alice@acme.test', kind: 'human', is_agent: false }],
    [HUMAN_BOB_ID, { id: HUMAN_BOB_ID, name: 'Bob Singh', email: 'bob@acme.test', kind: 'human', is_agent: false }],
    [DEFTY_USER_ID, { id: DEFTY_USER_ID, name: 'Defty', email: DEFTY_EMAIL, kind: 'agent', is_agent: true }],
    [STUDIO_USER_ID, { id: STUDIO_USER_ID, name: 'Studio', email: 'studio@agent.local', kind: 'agent', is_agent: true }],
    [QA_USER_ID, { id: QA_USER_ID, name: 'QA', email: 'qa@agent.local', kind: 'agent', is_agent: true }],
    [BOT_OTHER_USER_ID, { id: BOT_OTHER_USER_ID, name: 'Ops Bot', email: 'ops@agent.local', kind: 'agent', is_agent: true }],
  ]);
  state.employees = [
    {
      id: STUDIO_EMP_ID,
      user_id: STUDIO_USER_ID,
      is_active: true,
      is_deleted: false,
      runtime_kind: 'byoa',
      disabled_tools: [],
    },
    {
      id: QA_EMP_ID,
      user_id: QA_USER_ID,
      is_active: true,
      is_deleted: false,
      runtime_kind: 'byoa',
      disabled_tools: [],
    },
  ];
  state.threadMessages = [
    {
      id: PARENT_ID,
      userId: HUMAN_ALICE_ID,
      content: `<@${STUDIO_USER_ID}|Studio> can you check the build?`,
      createdAt: new Date('2026-12-18T10:00:00Z'),
    },
    {
      id: 'msg-studio-1',
      userId: STUDIO_USER_ID,
      content: 'Checked: unit tests pass, lint failed on one file.',
      createdAt: new Date('2026-12-18T10:01:00Z'),
    },
  ];
  state.groupHandles = [];
  state.enqueuedJobs = [];
}

function makeQueryResult(rows: unknown[]) {
  const promise = Promise.resolve(rows) as Promise<unknown[]> & {
    innerJoin: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    leftJoin: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    where: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    orderBy: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    limit: (...args: unknown[]) => Promise<unknown[]>;
  };
  promise.innerJoin = () => makeQueryResult(rows);
  promise.leftJoin = () => makeQueryResult(rows);
  promise.where = () => makeQueryResult(rows);
  promise.orderBy = () => makeQueryResult(rows);
  promise.limit = () => Promise.resolve(rows);
  return promise;
}

/**
 * Inspects simple Drizzle SQL AST chunks to pull bound string params when a
 * mock table needs to distinguish actor lookup vs group lookup.
 */
function extractBoundStrings(node: unknown, out: string[] = []): string[] {
  if (!node) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractBoundStrings(item, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if ('value' in node && 'encoder' in node) {
    const val = (node as { value: unknown }).value;
    if (typeof val === 'string') {
      out.push(val);
      return out;
    }
    if (Array.isArray(val)) {
      for (const item of val) extractBoundStrings(item, out);
      return out;
    }
  }
  if ('queryChunks' in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      extractBoundStrings(chunk, out);
    }
  }
  return out;
}

const lookups: unknown[] = [];
const mockDb = {
  select: (fields?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      lookups.push(table);
      if (table === spaces) {
        return makeQueryResult(state.spaceType ? [{ type: state.spaceType }] : []);
      }
      if (table === spaceMembers) {
        return makeQueryResult(state.spaceMemberIds.map((user_id) => ({ user_id })));
      }
      if (table === users && fields && 'role' in fields) return makeQueryResult([{ role: 'member' }]);
      if (table === users) {
        return {
          where: (cond: unknown) => {
            const ids = extractBoundStrings(cond);
            const found = ids.map((id) => state.usersById.get(id)).filter((u): u is MockUserRow => Boolean(u));
            return makeQueryResult(found.map((u) => ({ kind: u.kind, is_agent: u.is_agent })));
          },
        };
      }
      if (table === userGroups) {
        return {
          where: (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            const matched = state.groupHandles.filter((h) => bound.has(h));
            return makeQueryResult(matched.map((h) => ({ id: `group-${h}` })));
          },
        };
      }
      if (table === messages) {
        const buildRows = (excludeIds: Set<string>) =>
          state.threadMessages
            .filter((msg) => !excludeIds.has(msg.id))
            .map((msg) => {
              const u = state.usersById.get(msg.userId);
              return {
                id: msg.id,
                userId: msg.userId,
                content: msg.content,
                createdAt: msg.createdAt,
                userName: u?.name ?? 'Unknown',
                userEmail: u?.email ?? 'unknown@acme.test',
                userKind: u?.kind ?? 'human',
                userIsAgent: u?.is_agent ?? false,
                metadata: msg.metadata ?? null,
              };
            });
        return {
          innerJoin: () => ({
            where: (cond: unknown) => {
              // Exclude any bound message id that is not PARENT_ID (when excludeMessageId is used).
              const bound = extractBoundStrings(cond);
              const excludeIds = new Set(bound.filter((v) => v !== ORG_ID && v !== SPACE_ID && v !== PARENT_ID));
              const rows = buildRows(excludeIds);
              // The bounded query excludes notices before ordering newest first.
              return bound.includes('system_note')
                ? makeQueryResult(rows.filter((row) => (row.metadata as { kind?: string } | null)?.kind !== 'system_note').reverse())
                : makeQueryResult(rows);
            },
          }),
        };
      }
      // The people a message names in its first word (a role lookup asks for no name).
      if (table === orgMembers && fields && 'name' in fields) {
        return {
          innerJoin: () => ({
            where: (cond: unknown) => {
              const bound = new Set(extractBoundStrings(cond));
              return makeQueryResult([...state.usersById.values()]
                .filter((u) => u.kind === 'human' && (bound.has(u.id) || bound.has(u.name.split(' ')[0]!.toLowerCase())))
                .map((u) => ({ name: u.name })));
            },
          }),
        };
      }
      if (table === agentEmployees) {
        // Explicit-mention query selects only { id, user_id } and filters active/non-deleted/non-defty/non-posting-only.
        const isExplicitMentionLookup = Boolean(fields && !('is_active' in fields));
        if (isExplicitMentionLookup) {
          const active = state.employees.filter(
            (emp) =>
              emp.is_active
              && !emp.is_deleted
              && emp.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND
              && !emp.disabled_tools.includes(POST_MESSAGES_ONLY_MARKER),
          );
          return makeQueryResult(active.map((emp) => ({ id: emp.id, user_id: emp.user_id })));
        }
        return makeQueryResult(state.employees);
      }
      return makeQueryResult([]);
    },
  }),
};

mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    db: mockDb,
  },
});

mock.module(new URL('../src/lib/queues.ts', import.meta.url).href, {
  namedExports: {
    QUEUE_NAMES: { AGENT_JOBS: 'agent-jobs', SCHEDULED_JOBS: 'scheduled-jobs' },
    enqueue: async (queue: string, name: string, data: unknown, opts?: unknown) => {
      state.enqueuedJobs.push({ queue, name, data, opts });
    },
  },
});

const { decideEmployeeThreadFollow, resolveEmployeeThreadFollowTarget } = await import(
  '../src/lib/employee-thread-follow.js'
);
const { dispatchAgentEmployeeMessage, resolveAgentEmployeeMessageTargets } = await import(
  '../src/lib/dispatch-agent-message.js'
);

const activeStudio = {
  id: STUDIO_EMP_ID,
  userId: STUDIO_USER_ID,
  isActive: true,
  isDeleted: false,
  isPostingOnly: false,
  hasSpaceAccess: true,
};

const activeQa = {
  id: QA_EMP_ID,
  userId: QA_USER_ID,
  isActive: true,
  isDeleted: false,
  isPostingOnly: false,
  hasSpaceAccess: true,
};

describe('BYOA Single-Employee Thread Follow-Up', () => {
  beforeEach(() => {
    resetState();
  });

  describe('Pure decision function: decideEmployeeThreadFollow', () => {
    test('human follow-up to a single active BYOA employee wakes that employee', () => {
      const result = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'Can you also check staging?',
        priorMessages: [
          { userId: HUMAN_ALICE_ID, content: `<@${STUDIO_USER_ID}|Studio> check build` },
          { userId: STUDIO_USER_ID, content: 'Build is green.', employee: activeStudio, isAgentUser: true },
        ],
      });

      assert.deepEqual(result, {
        followEmployeeId: STUDIO_EMP_ID,
        reason: 'single_employee_thread',
      });
    });

    test('works in private and group_dm threads, but never in dm or agent_conversation', () => {
      for (const spaceType of ['public', 'private', 'group_dm']) {
        const res = decideEmployeeThreadFollow({
          spaceType,
          parentId: PARENT_ID,
          actorUserId: HUMAN_ALICE_ID,
          actorIsAgent: false,
          content: 'Follow up question',
          priorMessages: [
            { userId: STUDIO_USER_ID, employee: activeStudio, isAgentUser: true },
          ],
        });
        assert.equal(res.followEmployeeId, STUDIO_EMP_ID, `expected follow in ${spaceType}`);
        assert.equal(res.reason, 'single_employee_thread');
      }

      for (const spaceType of ['dm', 'agent_conversation']) {
        const res = decideEmployeeThreadFollow({
          spaceType,
          parentId: PARENT_ID,
          actorUserId: HUMAN_ALICE_ID,
          actorIsAgent: false,
          content: 'Follow up question',
          priorMessages: [
            { userId: STUDIO_USER_ID, employee: activeStudio, isAgentUser: true },
          ],
        });
        assert.deepEqual(res, { followEmployeeId: null, reason: 'unsupported_space_type' });
      }
    });

    test('top-level message (no parentId) and silent notices never follow', () => {
      const topLevel = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: null,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'General update',
        priorMessages: [{ userId: STUDIO_USER_ID, employee: activeStudio, isAgentUser: true }],
      });
      assert.deepEqual(topLevel, { followEmployeeId: null, reason: 'not_a_thread' });

      const notice = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'Posted note card',
        notice: 'note_card',
        priorMessages: [{ userId: STUDIO_USER_ID, employee: activeStudio, isAgentUser: true }],
      });
      assert.deepEqual(notice, { followEmployeeId: null, reason: 'silent_notice' });
    });

    test('explicit mentions (human, second agent, @here, @all, @defty, @group) suppress implicit follow', () => {
      const priorMessages = [
        { userId: HUMAN_ALICE_ID, content: `<@${STUDIO_USER_ID}|Studio> check build` },
        { userId: STUDIO_USER_ID, content: 'Done.', employee: activeStudio, isAgentUser: true },
      ];

      const cases = [
        { content: `<@${QA_USER_ID}|QA> please verify`, mentionedUserIds: [QA_USER_ID] },
        { content: `<@${HUMAN_BOB_ID}|Bob> thoughts?`, mentionedUserIds: [HUMAN_BOB_ID] },
        { content: '<@unknown-id> check this', mentionedUserIds: [] },
        { content: 'Hey @here please take a look', mentionedUserIds: [] },
        { content: 'FYI @all', mentionedUserIds: [] },
        { content: 'Hey @defty summarize this', mentionedUserIds: [] },
        { content: 'Looping in @backend', mentionedUserIds: [], hasExplicitGroupMention: true },
      ];

      for (const testCase of cases) {
        const res = decideEmployeeThreadFollow({
          spaceType: 'public',
          parentId: PARENT_ID,
          actorUserId: HUMAN_ALICE_ID,
          actorIsAgent: false,
          priorMessages,
          ...testCase,
        });
        assert.deepEqual(
          res,
          { followEmployeeId: null, reason: 'explicit_mention' },
          `expected explicit_mention for "${testCase.content}"`,
        );
      }
    });

    test('the latest answer wins when several agents spoke', () => {
      const twoEmployees = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'What do we think?',
        priorMessages: [
          { userId: HUMAN_ALICE_ID, content: 'Start' },
          { userId: STUDIO_USER_ID, content: 'Studio view', employee: activeStudio, isAgentUser: true },
          { userId: QA_USER_ID, content: 'QA view', employee: activeQa, isAgentUser: true },
        ],
      });
      assert.deepEqual(twoEmployees, { followEmployeeId: QA_EMP_ID, reason: 'single_employee_thread' });

      const deftyAndByoa = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'Any updates?',
        priorMessages: [
          { userId: HUMAN_ALICE_ID, content: 'Start' },
          { userId: DEFTY_USER_ID, content: 'Defty reply', isDefty: true, isAgentUser: true },
          { userId: STUDIO_USER_ID, content: 'Studio reply', employee: activeStudio, isAgentUser: true },
        ],
      });
      assert.deepEqual(deftyAndByoa, { followEmployeeId: STUDIO_EMP_ID, reason: 'single_employee_thread' });
    });

    test('Defty-only thread does not wake any BYOA employee', () => {
      const res = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'Tell me more',
        priorMessages: [
          { userId: HUMAN_ALICE_ID, content: 'Hey @defty' },
          { userId: DEFTY_USER_ID, content: 'Sure!', isDefty: true, isAgentUser: true },
        ],
      });
      assert.deepEqual(res, { followEmployeeId: null, reason: 'no_employee_in_thread' });
    });

    test('bot-authored reply NEVER triggers another agent via follow-up (loop suppression)', () => {
      const otherBotReply = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: BOT_OTHER_USER_ID,
        actorIsAgent: true,
        content: 'Automated status update',
        priorMessages: [
          { userId: STUDIO_USER_ID, content: 'Ready', employee: activeStudio, isAgentUser: true },
        ],
      });
      assert.deepEqual(otherBotReply, { followEmployeeId: null, reason: 'bot_origin_suppressed' });

      // Even if caller mistakenly passed actorIsAgent: false for the employee's own userId.
      const selfReply = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: STUDIO_USER_ID,
        actorIsAgent: false,
        content: 'Follow-up note from myself',
        priorMessages: [
          { userId: STUDIO_USER_ID, content: 'Ready', employee: activeStudio, isAgentUser: true },
        ],
      });
      assert.deepEqual(selfReply, { followEmployeeId: null, reason: 'bot_origin_suppressed' });
    });

    test('paused, deleted, posting-only, or space-removed employee returns employee_unavailable', () => {
      const unavailableStates = [
        { ...activeStudio, isActive: false },
        { ...activeStudio, isDeleted: true },
        { ...activeStudio, isPostingOnly: true },
        { ...activeStudio, hasSpaceAccess: false },
      ];

      for (const emp of unavailableStates) {
        const res = decideEmployeeThreadFollow({
          spaceType: 'private',
          parentId: PARENT_ID,
          actorUserId: HUMAN_ALICE_ID,
          actorIsAgent: false,
          content: 'Still there?',
          priorMessages: [
            { userId: HUMAN_ALICE_ID, content: 'Start' },
            { userId: STUDIO_USER_ID, content: 'Earlier reply', employee: emp, isAgentUser: true },
          ],
        });
        assert.deepEqual(res, { followEmployeeId: null, reason: 'employee_unavailable' });
      }
    });

    test('thread explicitly directed away to another human does not pull the employee back in', () => {
      const directedByEarlierMention = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_BOB_ID,
        actorIsAgent: false,
        content: 'Sure, looking now',
        priorMessages: [
          { userId: HUMAN_ALICE_ID, content: `<@${STUDIO_USER_ID}|Studio> check build` },
          { userId: STUDIO_USER_ID, content: 'Lint failed on foo.ts', employee: activeStudio, isAgentUser: true },
          { userId: HUMAN_ALICE_ID, content: `<@${HUMAN_BOB_ID}|Bob> can you fix foo.ts?` },
        ],
      });
      assert.deepEqual(directedByEarlierMention, { followEmployeeId: null, reason: 'directed_away' });

      const directedByFirstName = decideEmployeeThreadFollow({
        spaceType: 'public',
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        actorIsAgent: false,
        content: 'Bob, can you take this over?',
        priorMessages: [
          { userId: HUMAN_BOB_ID, content: 'Watching this thread' },
          { userId: STUDIO_USER_ID, content: 'Lint failed on foo.ts', employee: activeStudio, isAgentUser: true },
        ],
        participantFirstNames: ['Bob'],
      });
      assert.deepEqual(directedByFirstName, { followEmployeeId: null, reason: 'directed_to_participant' });
    });

    const ask = { userId: HUMAN_ALICE_ID, content: `<@${STUDIO_USER_ID}|Studio> check build`, asked: [activeStudio] };
    const answer = { userId: STUDIO_USER_ID, content: 'Build is green.', employee: activeStudio, isAgentUser: true };
    const sentLine = { userId: DEFTY_USER_ID, content: 'Sent to Studio.', isDefty: true, isAgentUser: true, isNotice: true };
    const more = { userId: HUMAN_ALICE_ID, content: 'And staging?' };
    const decide = (priorMessages: Parameters<typeof decideEmployeeThreadFollow>[0]['priorMessages'], over = {}) => decideEmployeeThreadFollow({
      spaceType: 'public', parentId: PARENT_ID, actorUserId: HUMAN_ALICE_ID, actorIsAgent: false, content: 'And production?', priorMessages, ...over,
    });

    test('a line about where a question went is nobody taking part', () => {
      assert.deepEqual(decide([ask, sentLine, answer]), { followEmployeeId: STUDIO_EMP_ID, reason: 'single_employee_thread' });
      assert.deepEqual(decide([ask, sentLine, answer, more, sentLine, answer, more, sentLine, answer]),
        { followEmployeeId: STUDIO_EMP_ID, reason: 'single_employee_thread' });
      assert.deepEqual(decide([more, sentLine]), { followEmployeeId: null, reason: 'no_employee_in_thread' });
    });

    test('the agent asked last is next, also before it answered', () => {
      assert.deepEqual(decide([ask, sentLine]), { followEmployeeId: STUDIO_EMP_ID, reason: 'asked_last' });
      assert.deepEqual(decide([ask, sentLine, more, more]), { followEmployeeId: STUDIO_EMP_ID, reason: 'asked_last' });
      const askQa = { userId: HUMAN_ALICE_ID, content: `<@${QA_USER_ID}|QA> and you?`, asked: [activeQa] };
      assert.deepEqual(decide([ask, answer, askQa, sentLine]), { followEmployeeId: QA_EMP_ID, reason: 'asked_last' });
      assert.deepEqual(decide([{ ...ask, asked: [activeStudio, activeQa] }]), { followEmployeeId: null, reason: 'mixed_agents' }, 'two asked at once');
    });

    test('Defty that answered something itself does take part', () => {
      const defty = { userId: DEFTY_USER_ID, content: 'Here is the plan.', isDefty: true, isAgentUser: true };
      assert.deepEqual(decide([ask, answer, defty]), { followEmployeeId: null, reason: 'no_employee_in_thread' });
      assert.deepEqual(decide([defty, ask, sentLine]), { followEmployeeId: STUDIO_EMP_ID, reason: 'asked_last' });
    });

    test('the latest answer wins even when a different agent was asked last', () => {
      assert.equal(decide([ask, { ...more, asked: [activeQa] }, answer]).followEmployeeId, STUDIO_EMP_ID);
    });

    test('picked people, typed handles and groups redirect the next reply even with native mentions off', () => {
      const previous = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
      delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
      try {
        for (const content of ['[[deft:person:u-kai]] please review', '@Kai, please review', '@design please review']) {
          assert.equal(decide([ask, answer], { content }).reason, 'explicit_mention', content);
          assert.equal(decide([ask, answer, { ...more, content }]).reason, 'directed_away', content);
          assert.equal(decide([ask, { ...more, content }, answer]).followEmployeeId, STUDIO_EMP_ID);
        }
        for (const content of ['Please send to pat@example.com', 'Try `@design`']) {
          assert.equal(decide([ask, answer, { ...more, content }]).followEmployeeId, STUDIO_EMP_ID);
        }
      } finally {
        if (previous !== undefined) process.env.DEFT_NATIVE_MENTIONS_ENABLED = previous;
      }
    });

    test('small words and the active agent’s own name never divert a reply', () => {
      const employee = { ...activeStudio, name: 'Studio Assistant' };
      for (const word of ['No', 'Yes', 'So', 'OK', 'Well', 'Wait', 'Sure', 'Thanks', 'Please', 'Studio']) {
        const result = decide([{ ...answer, employee }], { participantFirstNames: [word], content: word + ', I meant Tuesday.' });
        assert.equal(result.followEmployeeId, STUDIO_EMP_ID, word);
      }
    });

    test('addressing another person by name lasts until the agent is asked again', () => {
      const names = { participantFirstNames: ['Bob'] };
      const toBob = { userId: HUMAN_ALICE_ID, content: 'Hey Bob, can you book the room?' };
      assert.deepEqual(decide([ask, answer], { ...names, content: 'Hey Bob, can you book the room?' }), { followEmployeeId: null, reason: 'directed_to_participant' });
      assert.equal(decide([ask, answer, toBob], names).followEmployeeId, null);
      assert.deepEqual(decide([ask, answer, toBob, ask, sentLine], names), { followEmployeeId: STUDIO_EMP_ID, reason: 'single_employee_thread' }, 'the agent was asked again');
    });
  });

  describe('Dispatch resolution precedence: resolveAgentEmployeeMessageTargets & dispatchAgentEmployeeMessage', () => {
    test('a private thread of people needs no member, employee or participant lookup', async () => {
      state.spaceType = 'private';
      state.threadMessages = [{ id: PARENT_ID, userId: HUMAN_BOB_ID, content: 'Ready?', createdAt: new Date() }];
      lookups.length = 0;
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID, spaceId: SPACE_ID, actorUserId: HUMAN_ALICE_ID, actorIsAgent: false,
        parentId: PARENT_ID, content: 'Bob, can you help?',
      });
      assert.deepEqual(targets.employeeIds, []);
      assert.deepEqual(lookups, [spaces, messages]);
    });

    test('human follow-up to a single active BYOA employee in a thread wakes that employee with followed: true', async () => {
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Can you run the integration tests too?',
        mentionedUserIds: [],
        parentId: PARENT_ID,
      });

      assert.deepEqual(targets, {
        employeeIds: [STUDIO_EMP_ID],
        isDirect: false,
        followed: true,
      });

      const dispatch = await dispatchAgentEmployeeMessage({
        messageId: 'msg-human-followup-1',
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Can you run the integration tests too?',
        mentionedUserIds: [],
        parentId: PARENT_ID,
      });

      assert.deepEqual(dispatch, {
        queuedEmployeeIds: [STUDIO_EMP_ID],
        isDirect: false,
        followed: true,
      });
      assert.equal(state.enqueuedJobs.length, 1);
      assert.equal(state.enqueuedJobs[0]?.name, 'agent-employee-message');
      assert.deepEqual(state.enqueuedJobs[0]?.data, {
        messageId: 'msg-human-followup-1',
        spaceId: SPACE_ID,
        orgId: ORG_ID,
        employeeId: STUDIO_EMP_ID,
        isDM: false,
        followed: true,
      });
    });

    test('follow-ups keep reaching the agent with the server\'s own lines in between, and before it answered', async () => {
      const line = (id: string) => ({
        id, userId: DEFTY_USER_ID, content: 'Sent to Studio. They will reply here when they pick it up.', createdAt: new Date('2026-12-18T10:00:30Z'),
        metadata: { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: STUDIO_EMP_ID, delivery_state: 'sent' },
      });
      const followUp = (over = {}) => resolveEmployeeThreadFollowTarget({
        orgId: ORG_ID, spaceId: SPACE_ID, parentId: PARENT_ID, actorUserId: HUMAN_ALICE_ID, content: 'And staging?', ...over,
      });
      const [question, answer] = state.threadMessages as [MockMessageRow, MockMessageRow];

      state.threadMessages = [question, line('line-1'), answer, line('line-2')];
      assert.deepEqual(await followUp(), { followEmployeeId: STUDIO_EMP_ID, reason: 'single_employee_thread' });
      state.threadMessages = [question, line('line-1')];
      assert.deepEqual(await followUp(), { followEmployeeId: STUDIO_EMP_ID, reason: 'asked_last' });
      // Defty saying the same words itself did take part.
      state.threadMessages = [question, answer, { ...line('line-1'), metadata: null }];
      assert.deepEqual(await followUp(), { followEmployeeId: null, reason: 'no_employee_in_thread' });
      // Bob has neither written nor been mentioned in this thread.
      state.threadMessages = [question, line('line-1'), answer];
      assert.equal((await followUp({ content: 'Bob, can you book the room?' })).followEmployeeId, STUDIO_EMP_ID);
    });

    test('explicit mention of a second agent wins over implicit follow (only the addressed agent wakes)', async () => {
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: `<@${QA_USER_ID}|QA> please verify the fix`,
        mentionedUserIds: [QA_USER_ID],
        parentId: PARENT_ID,
      });

      assert.deepEqual(targets, {
        employeeIds: [QA_EMP_ID],
        isDirect: false,
        followed: false,
      });
    });

    test('explicit mention of a human suppresses implicit agent follow', async () => {
      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: `<@${HUMAN_BOB_ID}|Bob> can you review this?`,
        mentionedUserIds: [HUMAN_BOB_ID],
        parentId: PARENT_ID,
      });

      assert.deepEqual(targets, {
        employeeIds: [],
        isDirect: false,
        followed: false,
      });
    });

    test('unbound plain @claude or @chatgpt handle suppresses implicit employee thread follow', async () => {
      for (const content of ['@claude summarize this thread', 'Please summarize @chatgpt.']) {
        const targets = await resolveAgentEmployeeMessageTargets({
          orgId: ORG_ID,
          spaceId: SPACE_ID,
          actorUserId: HUMAN_ALICE_ID,
          content,
          mentionedUserIds: [],
          parentId: PARENT_ID,
        });
        assert.deepEqual(targets, {
          employeeIds: [],
          isDirect: false,
          followed: false,
        });
      }
    });

    test('explicit @group mention suppresses implicit agent follow even when mentionedUserIds is omitted', async () => {
      state.groupHandles = ['backend'];

      const targets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Hey @backend please inspect this',
        parentId: PARENT_ID,
      });

      assert.deepEqual(targets, {
        employeeIds: [],
        isDirect: false,
        followed: false,
      });
    });

    test('the latest answer in a mixed thread selects QA or leaves it to Defty', async () => {
      state.threadMessages.push({
        id: 'msg-qa-1',
        userId: QA_USER_ID,
        content: 'QA checks also ran.',
        createdAt: new Date('2026-12-18T10:02:00Z'),
      });

      const studioPlusQa = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Can we ship this?',
        parentId: PARENT_ID,
      });
      assert.deepEqual(studioPlusQa, {
        employeeIds: [QA_EMP_ID],
        isDirect: false,
        followed: true,
      });

      // Replace QA reply with Defty reply -> Defty + Studio mixed thread
      state.threadMessages[state.threadMessages.length - 1] = {
        id: 'msg-defty-1',
        userId: DEFTY_USER_ID,
        content: 'Defty summary here.',
        createdAt: new Date('2026-12-18T10:02:00Z'),
      };

      const deftyPlusStudio = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Can we ship this?',
        parentId: PARENT_ID,
      });
      assert.deepEqual(deftyPlusStudio, {
        employeeIds: [],
        isDirect: false,
        followed: false,
      });
    });

    test('bot-authored reply NEVER triggers another agent via follow-up (both explicit flag and DB user lookup)', async () => {
      const withFlag = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: BOT_OTHER_USER_ID,
        actorIsAgent: true,
        content: 'Bot status update',
        parentId: PARENT_ID,
      });
      assert.deepEqual(withFlag, {
        employeeIds: [],
        isDirect: false,
        followed: false,
      });

      // Even without actorIsAgent passed, DB lookup sees users.is_agent = true and suppresses.
      const viaDbLookup = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: BOT_OTHER_USER_ID,
        content: 'Bot status update without flag',
        parentId: PARENT_ID,
      });
      assert.deepEqual(viaDbLookup, {
        employeeIds: [],
        isDirect: false,
        followed: false,
      });
    });

    test('paused, deleted, or space-removed employee does not wake on follow-up', async () => {
      // Paused employee
      state.employees[0]!.is_active = false;
      const pausedFollow = await resolveEmployeeThreadFollowTarget({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Any update?',
      });
      assert.deepEqual(pausedFollow, { followEmployeeId: null, reason: 'employee_unavailable' });

      const pausedTargets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Any update?',
        parentId: PARENT_ID,
      });
      assert.deepEqual(pausedTargets, { employeeIds: [], isDirect: false, followed: false });

      // Deleted employee
      state.employees[0]!.is_active = true;
      state.employees[0]!.is_deleted = true;
      const deletedFollow = await resolveEmployeeThreadFollowTarget({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Any update?',
      });
      assert.deepEqual(deletedFollow, { followEmployeeId: null, reason: 'employee_unavailable' });

      // Removed from private space
      state.employees[0]!.is_deleted = false;
      state.spaceType = 'private';
      state.spaceMemberIds = [HUMAN_ALICE_ID, HUMAN_BOB_ID]; // Studio removed
      const removedFollow = await resolveEmployeeThreadFollowTarget({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        parentId: PARENT_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Any update?',
      });
      assert.deepEqual(removedFollow, { followEmployeeId: null, reason: 'employee_unavailable' });

      const removedTargets = await resolveAgentEmployeeMessageTargets({
        orgId: ORG_ID,
        spaceId: SPACE_ID,
        actorUserId: HUMAN_ALICE_ID,
        content: 'Any update?',
        parentId: PARENT_ID,
      });
      assert.deepEqual(removedTargets, { employeeIds: [], isDirect: false, followed: false });
    });

    test('direct DM / agent_conversation reaches Studio for ordinary or explicit Studio posts, but suppresses unbound @claude/@chatgpt and other-agent mentions', async () => {
      for (const spaceType of ['dm', 'agent_conversation'] as const) {
        resetState();
        state.spaceType = spaceType;
        state.spaceMemberIds = [HUMAN_ALICE_ID, STUDIO_USER_ID];

        const ordinary = await resolveAgentEmployeeMessageTargets({
          orgId: ORG_ID,
          spaceId: SPACE_ID,
          actorUserId: HUMAN_ALICE_ID,
          content: 'Quick question in DM',
          parentId: PARENT_ID,
        });
        assert.deepEqual(ordinary, {
          employeeIds: [STUDIO_EMP_ID],
          isDirect: true,
          followed: false,
        });

        const explicitStudio = await resolveAgentEmployeeMessageTargets({
          orgId: ORG_ID,
          spaceId: SPACE_ID,
          actorUserId: HUMAN_ALICE_ID,
          content: `<@${STUDIO_USER_ID}|Studio> Quick question`,
        });
        assert.deepEqual(explicitStudio, {
          employeeIds: [STUDIO_EMP_ID],
          isDirect: true,
          followed: false,
        });

        for (const unboundContent of [
          '@claude summarize this',
          'Please check @chatgpt.',
          `<@${QA_USER_ID}|QA> summarize`,
          '@defty summarize',
        ]) {
          // `absent` names an agent that is not here; it only decides what the sender is told.
          const { absent: _absent, ...suppressed } = await resolveAgentEmployeeMessageTargets({
            orgId: ORG_ID,
            spaceId: SPACE_ID,
            actorUserId: HUMAN_ALICE_ID,
            content: unboundContent,
          });
          assert.deepEqual(
            suppressed,
            { employeeIds: [], isDirect: true, followed: false },
            `${spaceType} must not wake Studio for "${unboundContent}"`,
          );
        }
      }
    });
  });
});
