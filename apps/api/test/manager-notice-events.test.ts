import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  burnoutAlerts, managerSettings, messages, notifications, orgMembers, orgs, tasks, wikiPages,
} from '@deft/db/schema';
import { notificationToastFor } from '../../web/src/lib/notification-toast.js';

const manager = { userId: 'manager', role: 'admin' };
const member = { userId: 'member', name: 'Sam', role: 'member' };
const org = { id: 'org', timezone: 'UTC' };
type Notice = { id: string; org_id: string; user_id: string; type: string; title: string; body: string };
const saved: Notice[] = [];
const events: [string, string, string, Notice][] = [];
const inbox: [string, number, unknown][] = [];
let enabled = true;
let wikiCounts: number[];

function rowsFor(table: unknown, fields?: Record<string, unknown>) {
  if (table === orgs) return [org];
  if (table === orgMembers) return fields?.name ? [member] : [manager];
  if (table === managerSettings) return [{
    team_pulse_frequency: enabled ? 'weekly' : 'off',
    burnout_alerts_enabled: enabled,
    weekly_digest_enabled: enabled,
  }];
  // Late nights, a burst of authorship, stalled commitments and due tasks cross the alert threshold.
  if (table === wikiPages) return [{ count: wikiCounts.shift() }];
  if (table === messages) return [{ count: 7 }];
  if (table === tasks) return [{ count: 20 }];
  // The digest looks for the notice of an earlier try.
  if (table === notifications) return [...saved];
  throw new Error('Unexpected read');
}

const db = {
  select: (fields?: Record<string, unknown>) => ({
    from(table: unknown) {
      const rows = rowsFor(table, fields);
      return Object.assign(rows, {
        innerJoin() { return this; },
        leftJoin() { return this; },
        where() { return this; },
        limit() { return this; },
      });
    },
  }),
  insert: (table: unknown) => ({
    values(values: Omit<Notice, 'id'>) {
      if (table === burnoutAlerts) return;
      assert.equal(table, notifications);
      const notice = { ...values, id: `notice-${saved.length + 1}` };
      saved.push(notice);
      return { onConflictDoNothing() { return this; }, returning: () => [notice] };
    },
  }),
};

function fake(name: string, namedExports: Record<string, unknown>) {
  mock.module(new URL(`../src/${name}.ts`, import.meta.url).href, { namedExports });
}
fake('lib/db', { db });
// The live notice is sent by its id: the rule for who still gets it is read then (leader-notices-db.test.ts).
fake('lib/notification-delivery', { emitVisibleNotifications: async (targets: Notice[]) => {
  for (const { id, org_id, user_id } of targets) events.push([org_id, user_id, 'notification:new', saved.find((notice) => notice.id === id)!]);
} });
// The Inbox entry is made before the live notice, so the badge read it sets off counts it.
fake('lib/attention', {
  syncNotificationToAttention: async (notice: Notice, options: unknown) => { inbox.push([notice.id, events.length, options]); },
});
fake('lib/llm', { llm: () => ({ text: 'Check in with Sam.' }) });
fake('lib/org-ai-config', { getOrgAIConfig: () => ({}) });
fake('lib/space-visibility', { readableSpaceSql() {} });
fake('lib/wiki-visibility', { visibleWikiPageCondition() {} });
fake('lib/task-visibility', { visibleTaskSql() {} });
fake('services/manager-pulse', {
  generateManagerPulse: () => ({ healthCards: [], actionItems: [], summary: 'Team update' }),
});
fake('services/weekly-digest', { generateWeeklyDigest: () => 'Weekly update' });

const { handleManagerPulse } = await import('../src/workers/handlers/manager-pulse.js');
const { handleWeeklyDigest } = await import('../src/workers/handlers/weekly-digest.js');
const { detectBurnout } = await import('../src/services/burnout-detector.js');
const job = { id: 'job', name: 'test', attempts: 1, data: {} };
const context = {
  userId: manager.userId, doNotDisturb: false, ownMessageIds: new Set<string>(), visible: true, openRoomId: null,
};

for (const [name, run] of [
  ['weekly digest', () => handleWeeklyDigest(job)],
  ['manager pulse', () => handleManagerPulse(job)],
  ['strain alert', () => {
    wikiCounts = [8, 2, 5]; // Recent pages, baseline pages, stalled commitments.
    return detectBurnout(org.id);
  }],
] as const) {
  test(`${name} identifies its saved notice for the intended manager and respects opt-out`, async () => {
    saved.length = events.length = inbox.length = 0;
    enabled = false;
    await run();
    assert.equal(saved.length, 0);
    assert.equal(events.length, 0);

    enabled = true;
    await run();
    assert.equal(saved.length, 1);
    assert.equal(events.length, 1);
    assert.deepEqual(inbox, [[saved[0]!.id, 0, { deliver: false }]]);
    const [orgId, userId, event, payload] = events[0]!;
    const { id, user_id } = saved[0]!;
    assert.deepEqual([orgId, userId, event], [org.id, manager.userId, 'notification:new']);
    assert.deepEqual([payload.id, payload.user_id], [id, user_id]);
    assert.equal(notificationToastFor(payload, context)?.id, id);
    assert.equal(notificationToastFor(payload, { ...context, userId: member.userId }), null);
    assert.equal(notificationToastFor(payload, { ...context, doNotDisturb: true }), null);
  });
}
