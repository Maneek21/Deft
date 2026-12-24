/**
 * New Inbox items are checked for all their people in one statement
 * (filterVisibleAttentionItemsForDelivery, lib/attention.ts). It must answer
 * for each person exactly as the check for that person alone does.
 *
 * In random workspaces with fixed seeds, everyone gets an item for every
 * source of every type, bare and as a notice naming something else too. The
 * answers for each pair of person and item are compared with the rule asked
 * person by person, and with the reference copy of release 170's rule: as
 * made, and again after people left rooms, were deactivated or became guests,
 * and messages, tasks, documents and pages were deleted.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-delivery-recipients-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { and, eq, inArray } from 'drizzle-orm';
import { attentionItems } from '@deft/db/schema';
import {
  ATTENTION_SOURCE_TYPES, ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE, attentionSourceTypesOf, filterVisibleAttentionItemsForDelivery, visibleAttentionCondition,
} from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { createAccessWorld, type AccessWorld } from './fixtures/access-world.js';
import { visibleAttentionCondition as referenceCondition } from './fixtures/attention-rule-with-calendar-reference.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
type Item = typeof attentionItems.$inferSelect;
let client: pg.Client;

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
});
after(async () => { await client?.end(); await closeDb(); });

/** An item for every person and source, of every type. */
async function giveItems(world: AccessWorld): Promise<Item[]> {
  const { random: { chance, pick }, org } = world;
  const id = (rows: ReadonlyArray<{ id: string }>) => rows.map((row) => row.id);
  const sourcesOf = (type: string): string[] => {
    if (type === 'message') return id(world.messages);
    if (type === 'space') return id(world.rooms);
    if (type === 'task') return id(world.tasks);
    if (type === 'document') return id(world.documents);
    if (type === 'document_access_request') return id(world.requests);
    if (type === 'agent_action') return id(world.actions);
    if (type === 'wiki_page') return id(world.wiki);
    if (type === 'task_sign_off') return id(signOffs);
    return Array.from({ length: 4 }, () => randomUUID());
  };
  /** A notice's metadata and link: whatever else it names, each with a rule of its own. */
  const names = (): { metadata: Record<string, unknown>; link: string | null } => {
    const metadata: Record<string, unknown> = { legacy_notification_id: randomUUID() };
    if (chance(0.3)) metadata.space_id = pick(world.rooms).id;
    if (chance(0.3)) metadata.message_id = pick(world.messages).id;
    if (chance(0.2)) metadata.task_id = pick(world.tasks).id;
    if (chance(0.1)) metadata.project_id = pick(world.projects);
    if (chance(0.2)) metadata.document_id = pick(world.documents).id;
    if (chance(0.15)) metadata.drive_id = pick(world.drives).id;
    const message = pick(world.messages);
    return { metadata, link: chance(0.3) ? `/chat?space=${message.space_id}&message=${message.id}` : null };
  };
  const signOffs = world.tasks.map((task) => ({
    id: randomUUID(), org_id: org, task_id: task.id, asked_by: pick(world.people), person_id: pick(world.people), version: 'v', status: 'signed_off', closed_at: new Date(),
  }));
  await world.insert('task_sign_offs', signOffs);
  const rows: Array<Record<string, unknown>> = [];
  const add = (user_id: string, source_type: string, source_id: string, metadata: Record<string, unknown>, link: string | null, kind = 'test') => {
    const item = randomUUID();
    rows.push({ id: item, org_id: org, user_id, kind, lane: 'needs_you', dedupe_key: item, source_type, source_id, title: 'item', metadata, link });
  };
  for (const type of ATTENTION_SOURCE_TYPES) {
    if (type === 'native_mention') continue;
    for (const source of sourcesOf(type)) {
      const notice = names();
      for (const person of world.people) {
        const help = type === 'agent_channel_event' ? { task_id: pick(world.tasks).id } : {};
        add(person, type, source, help, null);
        add(person, type, source, { ...notice.metadata, ...help }, notice.link);
      }
    }
  }
  for (const delivery of world.deliveries) {
    // Their own mention, and now and then somebody else's.
    add(delivery.recipient_user_id, 'native_mention', delivery.id, { native_mention_delivery_id: delivery.id }, null, 'mention');
    if (chance(0.1)) add(pick(world.people), 'native_mention', delivery.id, {}, null, 'mention');
    if (chance(0.1)) add(pick(world.people), 'notification', randomUUID(), { ...names().metadata, native_mention_delivery_id: delivery.id }, null, 'mention');
  }
  for (const page of world.wiki) {
    for (const person of world.people) add(person, 'wiki_page', page.id, { legacy_notification_id: randomUUID(), ...(chance(0.5) ? { wiki_page_id: page.id } : {}) }, `/knowledge?slug=${page.slug}`, 'wiki_update');
  }
  await world.insert('attention_items', rows);
  return db.select().from(attentionItems).where(eq(attentionItems.org_id, org));
}

/** The check as it was: one statement for each person, with that person's id written into it. */
async function personByPerson(items: Item[], rule: typeof visibleAttentionCondition): Promise<Set<string>> {
  const visible = new Set<string>();
  for (const person of new Set(items.map((item) => item.user_id))) {
    const own = items.filter((item) => item.user_id === person);
    const versions = new Map(own.map((item) => [item.id, item.version]));
    const rows = await db.select({ id: attentionItems.id, version: attentionItems.version }).from(attentionItems).where(and(
      eq(attentionItems.org_id, own[0]!.org_id), eq(attentionItems.user_id, person),
      inArray(attentionItems.id, own.map((item) => item.id)), rule(person, attentionSourceTypesOf(own)),
    ));
    for (const row of rows) if (versions.get(row.id) === row.version) visible.add(row.id);
  }
  return visible;
}

const describe = (world: AccessWorld, item: Item) => `${world.roleOf.get(item.user_id)} ${item.source_type} ${item.kind} ${JSON.stringify(item.metadata)} ${item.link ?? ''}`;

for (const seed of [20261223, 7, 4242]) {
  test(`one statement for everyone answers as one for each person (seed ${seed})`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const world = await createAccessWorld(client, seed);
    try {
      const items = await giveItems(world);
      const tally = new Map<string, { shown: number; hidden: number }>();
      const compare = async (when: string) => {
        const alone = await personByPerson(items, visibleAttentionCondition);
        const reference = await personByPerson(items, referenceCondition as typeof visibleAttentionCondition);
        const together = await filterVisibleAttentionItemsForDelivery(items);
        const shown = new Set(together.map((item) => item.id));
        assert.equal(shown.size, together.length, 'no item twice');
        const wrong = items.filter((item) => shown.has(item.id) !== alone.has(item.id)
          // Release 170 had no items about sign-offs: the others must be as it had them.
          || (item.source_type !== 'task_sign_off' && shown.has(item.id) !== reference.has(item.id)));
        assert.deepEqual(wrong.map((item) => describe(world, item)), [], `${when}: ${wrong.length} of ${items.length} differ`);
        for (const item of items) for (const key of [item.source_type, `role ${world.roleOf.get(item.user_id)}`]) {
          const count = tally.get(key) ?? { shown: 0, hidden: 0 };
          count[shown.has(item.id) ? 'shown' : 'hidden'] += 1;
          tally.set(key, count);
        }
        // One type at a time, as a message's notices are: a statement that plans that type's rule alone.
        for (const type of ATTENTION_SOURCE_TYPES) {
          const ofType = items.filter((item) => item.source_type === type);
          assert.deepEqual((await filterVisibleAttentionItemsForDelivery(ofType)).map((item) => item.id).sort(),
            ofType.map((item) => item.id).filter((id) => alone.has(id)).sort(), `${when}, ${type} alone`);
        }
        return shown;
      };
      const before = await compare('as made');
      await world.loseAccess();
      const after = await compare('after losing access');
      assert.ok([...before].some((id) => !after.has(id)), 'something was lost');

      // An item that changed since it was made is left out, whoever may see it.
      const changed = [...after].slice(0, 20);
      await client.query('UPDATE attention_items SET version=version+1 WHERE id=ANY($1::text[])', [changed]);
      const still = await compare('after some items changed');
      assert.ok(changed.every((id) => !still.has(id)));
      // An item handed over under another owner's name is nobody's.
      const [item] = await filterVisibleAttentionItemsForDelivery(items);
      assert.deepEqual(await filterVisibleAttentionItemsForDelivery([{ ...item!, user_id: world.people.find((id) => id !== item!.user_id)! }]), []);

      for (const key of [...ATTENTION_SOURCE_TYPES_WITH_ACCESS_RULE, 'role owner', 'role admin', 'role member', 'role guest']) {
        const count = tally.get(key)!;
        assert.ok(count.shown > 0 && count.hidden > 0, `${key}: shown ${count.shown}, hidden ${count.hidden}`);
      }
      t.diagnostic(`${items.length} items of ${world.people.length} people, three times`);
    } finally { await world.remove(); }
  });
}
