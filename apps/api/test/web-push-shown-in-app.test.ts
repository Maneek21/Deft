import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { attentionDeliveries, notifications, webPushSubscriptions } from '@deft/db/schema';

const item = {
  id: 'item', org_id: 'org', user_id: 'user', version: 1, state: 'open_unseen',
  source_type: 'task', kind: 'task_assigned', title: 'Task', priority: 'normal',
  metadata: { legacy_notification_id: 'notice' },
};
const row = {
  item, delivery: { status: 'queued', delivery_version: 1, attempt_count: 0, created_at: new Date() },
  preferences: { push: { enabled: true, tasks: true } },
};
const devices = [{ endpoint: 'first' }, { endpoint: 'second' }];
let shown = false;
let showDuring: string | undefined;
const sends: string[] = [];
const statuses: string[] = [];

const db = {
  select(fields?: Record<string, unknown>) {
    return {
      from(table: unknown) {
        const rows = table === notifications ? (shown ? [{ id: 'notice' }] : [])
          : table === webPushSubscriptions ? devices
          : fields?.delivery ? [row] : fields?.sentCount ? [{ sentCount: 0 }] : [];
        return {
          innerJoin() { return this; },
          where: () => Object.assign([...rows], {
            orderBy() { return this; },
            limit: () => rows,
          }),
        };
      },
    };
  },
  update: (table: unknown) => ({
    set: ({ status }: { status: string }) => ({
      where() { if (table === attentionDeliveries) statuses.push(status); },
    }),
  }),
};

// Replace every delivery dependency before loading the sender. Endpoints are just labels.
function fake(name: string, namedExports: Record<string, unknown>) {
  mock.module(new URL(`../src/lib/${name}.ts`, import.meta.url).href, { namedExports });
}
fake('db', { db });
fake('env', { env: { VAPID_PUBLIC_KEY: 'fake', VAPID_PRIVATE_KEY: 'fake', VAPID_SUBJECT: 'fake' } });
fake('queues', { enqueue: assert.fail, enqueueMany: assert.fail, QUEUE_NAMES: {} });
fake('paused-start', { assertNotPaused() {} });
fake('attention', {
  filterVisibleAttentionItems: () => [item],
  attentionItemStillVisible: () => true,
});
fake('app-integration-notification-delivery', { appIntegrationNotificationDeliveryCurrent: () => true });
fake('push-subscription', { revealPushSubscription: (device: unknown) => device });
fake('push-endpoint', {
  isPhoneEndpoint: () => false,
  pushAgentFor(endpoint: string) {
    if (endpoint === showDuring) shown = true;
  },
});
mock.module('web-push', { defaultExport: {
  setVapidDetails() {},
  sendNotification({ endpoint }: { endpoint: string }) { sends.push(endpoint); },
} });
const { sendAttentionDelivery } = await import('../src/lib/web-push.js');

async function deliver(showDuringLookup?: string) {
  shown = false;
  showDuring = showDuringLookup;
  sends.length = statuses.length = 0;
  return sendAttentionDelivery('delivery');
}

test('a notice shown while preparing the first device is suppressed', async () => {
  const result = await deliver('first');
  assert.deepEqual(sends, []);
  assert.deepEqual(statuses, ['suppressed']);
  assert.deepEqual(result, { skipped: true, reason: 'shown_in_app' });
});

test('a notice shown between devices stops further sends and preserves the first success', async () => {
  const result = await deliver('second');
  assert.deepEqual(sends, ['first']);
  assert.deepEqual(statuses, ['sent']);
  assert.deepEqual(result, { sent: 1, failed: 0 });
});

test('an unseen notice still reaches both devices', async () => {
  const result = await deliver();
  assert.deepEqual(sends, ['first', 'second']);
  assert.deepEqual(statuses, ['sent']);
  assert.deepEqual(result, { sent: 2, failed: 0 });
});
