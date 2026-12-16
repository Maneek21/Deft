/**
 * A save and a Needs-you read can raise the same approval at the same moment. Only one of them writes: the item keeps
 * what a single raise gives it, and nothing the reviewer has seen, acknowledged, snoozed or closed opens again.
 *
 * Runs the raise code of lib/attention.ts itself (cut from the file, so no database and no built packages are needed)
 * against a small stand-in that has what matters here: reads see only committed rows outside their own transaction,
 * a transaction's writes appear at commit, and advisory and row locks are held until the transaction ends. An item
 * insert also share-locks its owner's account row, as the foreign key does.
 *
 * A decision (approve, reject, expiry) or a member removal can commit at the same moment: no decided action may keep
 * an open item, and neither side may be left waiting on the other.
 * speed-inbox-attention-db.test.ts holds the same against PostgreSQL.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const source = readFileSync(new URL('../src/lib/attention.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function cut(from: number, to: string) {
  const end = source.indexOf(to, from);
  assert.ok(from > 0 && end > from, `the raise code is found up to ${to.trim()}`);
  return source.slice(from, end);
}
const afterEmit = source.indexOf('\n}\n', source.indexOf("console.warn('[attention] realtime delivery skipped:')")) + 3;
const code: string = ts.transpileModule(
  `${cut(afterEmit, '\nexport async function syncNotificationToAttention(')}
${cut(source.indexOf('export async function syncApprovalToAttention('), '\nexport async function ensureAttentionBackfillForUser(')}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText;

type Row = Record<string, any>;
type Rows = { items: Row[]; events: Row[] };
type Hold = { until: Promise<void>; reached: () => void };

function gate() {
  let open!: () => void;
  let reached!: () => void;
  const until = new Promise<void>((resolve) => { open = resolve; });
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  return { hold: { until, reached }, arrived, open };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function world(reviewers: string[] = ['requester']) {
  const committed: Rows = { items: [], events: [] };
  const log: string[] = [];
  const locks = new Map<string, Promise<void>>();
  /** `read`: holds back the answer of the next read outside a transaction. `write`: holds one action's item insert. */
  const holds: { read?: Hold; lock?: Hold; write?: Hold & { actionId: string }; failEvent?: boolean } = {};
  const actions = new Map<string, Row>();
  const rowLocks = new Map<string, { shared: Set<Promise<void>>; exclusive?: Promise<void> }>();
  let nextId = 0;

  const rowLock = (key: string) => rowLocks.get(key) ?? rowLocks.set(key, { shared: new Set() }).get(key)!;
  async function shareRow(key: string, held: Array<() => void> & { rows?: Set<string> }) {
    // As in PostgreSQL, a transaction already holding the row does not queue behind a waiting writer to hold it again.
    if (held.rows?.has(key)) return;
    const lock = rowLock(key);
    while (lock.exclusive) await lock.exclusive;
    (held.rows ??= new Set()).add(key);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    lock.shared.add(mine);
    held.push(() => { lock.shared.delete(mine); release(); });
  }
  async function takeRow(key: string, held: Array<() => void>) {
    const lock = rowLock(key);
    while (lock.exclusive) await lock.exclusive;
    let release!: () => void;
    lock.exclusive = new Promise<void>((resolve) => { release = resolve; });
    held.push(() => { lock.exclusive = undefined; release(); });
    while (lock.shared.size > 0) await Promise.all(lock.shared);
  }

  const table = (name: keyof Rows) => new Proxy({ name } as Row, { get: (_, key) => (key === 'name' ? name : String(key)) });
  const items = table('items');
  const events = table('events');
  const actionTable = table('actions');
  const userTable = table('users');
  const matches = (row: Row, where: any[]) => {
    const conditions: Array<[string, any, string?]> = Array.isArray(where[0]) ? where : [where as [string, any]];
    return conditions.every(([column, value, op]) => op === 'ne' ? row[column] !== value
      : op === 'in' ? value.includes(row[column]) : row[column] === value);
  };

  function executor(own: Rows | null, held: Array<() => void>) {
    const visible = (name: keyof Rows) => [
      ...committed[name].filter((row) => !own?.[name].some((mine) => mine.id === row.id)),
      ...(own?.[name] ?? []),
    ];
    const save = (name: keyof Rows, row: Row) => {
      const target = (own ?? committed)[name];
      const at = target.findIndex((existing) => existing.id === row.id);
      if (at < 0) target.push(row); else target[at] = row;
    };
    return {
      select: () => ({ from: (from: Row) => ({ where: (where: any[]) => {
        const read = async () => {
          log.push('select');
          await tick();
          const found = visible(from.name as keyof Rows).filter((row) => matches(row, where)).map((row) => ({ ...row }));
          const hold = holds.read;
          if (!own && hold) { holds.read = undefined; hold.reached(); await hold.until; }
          return found.slice(0, 1);
        };
        // A locking read waits for a writer of the row, then answers from what that writer committed.
        const locked = async (strength: string) => {
          assert.ok(own, 'a row lock ends with its transaction');
          log.push(`for ${strength} ${from.name}`);
          const source = from.name === 'users' ? reviewers.map((id) => ({ id })) : [...actions.values()];
          const wanted = source.filter((row) => matches(row, where)).map((row) => row.id).sort();
          for (const id of wanted) await shareRow(`${from.name}:${id}`, held);
          const now = from.name === 'users' ? source : [...actions.values()];
          return now.filter((row) => wanted.includes(row.id) && matches(row, where)).map((row) => ({ id: row.id }));
        };
        return { limit: read, for: locked, orderBy: () => ({ for: locked }) };
      } }) }),
      insert: (into: Row) => ({ values: (value: Row) => {
        const name: keyof Rows = into.name;
        return {
          onConflictDoUpdate: ({ set }: { set: Row }) => ({ returning: async () => {
            await tick();
            const hold = holds.write;
            if (hold && hold.actionId === value.source_id) { holds.write = undefined; hold.reached(); await hold.until; }
            if (own) await shareRow(`users:${value.user_id}`, held);
            log.push('write item');
            const existing = visible(name).find((row) => row.org_id === value.org_id && row.user_id === value.user_id && row.dedupe_key === value.dedupe_key);
            const row: Row = existing ? { ...existing } : { id: `item-${nextId += 1}`, event_count: 1, version: 1, seen_at: null, acknowledged_at: null, snoozed_until: null, resolved_at: null, resolution: null, ...value };
            if (existing) {
              for (const [key, next] of Object.entries(set)) row[key] = (next as Row | null)?.plusOne ? row[key] + 1 : next;
            }
            save(name, row);
            return [{ ...row }];
          } }),
          onConflictDoNothing: async () => {
            await tick();
            if (holds.failEvent) throw new Error('event refused');
            log.push('write event');
            if (!visible(name).some((row) => row.user_id === value.user_id && row.source_event_id === value.source_event_id)) {
              save(name, { id: `event-${nextId += 1}`, ...value });
            }
          },
        };
      } }),
      execute: async (statement: { text: string; values: unknown[] }) => {
        assert.match(statement.text, /pg_advisory_xact_lock/, 'the lock ends with its transaction');
        const key = String(statement.values[0]);
        const ahead = locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>((resolve) => { release = resolve; });
        locks.set(key, ahead.then(() => mine));
        held.push(release);
        await ahead;
        log.push(`lock ${key}`);
        const hold = holds.lock;
        if (hold) { holds.lock = undefined; hold.reached(); await hold.until; }
      },
    };
  }

  const db = {
    ...executor(null, []),
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const own: Rows = { items: [], events: [] };
      const held: Array<() => void> = [];
      log.push('begin');
      try {
        const result = await work(executor(own, held));
        for (const name of ['items', 'events'] as const) {
          for (const row of own[name]) {
            const at = committed[name].findIndex((existing) => existing.id === row.id);
            if (at < 0) committed[name].push(row); else committed[name][at] = row;
          }
        }
        log.push('commit');
        return result;
      } catch (error) {
        log.push('rollback');
        throw error;
      } finally {
        held.forEach((release) => release());
      }
    },
  };

  const dependencies: Row = {
    db,
    attentionItems: items,
    attentionEvents: events,
    agentActions: actionTable,
    users: userTable,
    and: (...conditions: unknown[]) => conditions,
    eq: (column: string, value: unknown) => [column, value],
    ne: (column: string, value: unknown) => [column, value, 'ne'],
    inArray: (column: string, value: unknown) => [column, value, 'in'],
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      text: strings.join('?'), values, plusOne: strings.join('?').includes('+ 1'),
    }),
    ensureActionApprovers: async () => reviewers,
    approvalToAttentionDraft: (action: Row, userId: string) => ({
      orgId: action.org_id, userId, kind: 'approval', lane: 'needs_you', priority: 'normal',
      dedupeKey: `approval:${action.id}`, sourceType: 'agent_action', sourceId: action.id,
      sourceEventId: `approval-requested:${action.id}`, title: 'Review create task',
    }),
    emitAttention: async (event: string, item: Row) => { log.push(`emit ${event} ${item.user_id}`); },
    scheduleAttentionDelivery: async (item: Row) => { log.push(`push ${item.user_id}`); },
  };
  const exports: Row = {};
  new Function('exports', ...Object.keys(dependencies), code)(exports, ...Object.values(dependencies));
  const raise = exports.syncApprovalToAttention as (action: Row, options?: Row) => Promise<unknown[]>;
  const sync = (pending: Row, options?: Row) => {
    if (!actions.has(pending.id)) actions.set(pending.id, { ...pending });
    return raise(pending, options);
  };
  /**
   * As every decision does: the action row is taken and changed in one transaction, and after the commit the
   * open items of the action are closed. `removing` first takes that member's account row, as removing them does.
   */
  async function decide(actionId: string, change: Row, removing?: string) {
    const held: Array<() => void> = [];
    if (removing) await takeRow(`users:${removing}`, held);
    await takeRow(`actions:${actionId}`, held);
    Object.assign(actions.get(actionId)!, change);
    held.forEach((release) => release());
    for (const item of committed.items) {
      if (item.source_id === actionId) Object.assign(item, { state: 'resolved', resolution: 'decided' });
    }
  }
  const emits = () => log.filter((line) => line.startsWith('emit '));
  const open = () => committed.items.filter((item) => item.state !== 'resolved');
  return { sync, decide, committed, log, holds, emits, open };
}

/** True once `work` has finished, giving everything that can still run its turn first. */
async function settled(work: Promise<unknown>) {
  let done = false;
  void work.finally(() => { done = true; }).catch(() => undefined);
  for (let turns = 0; turns < 100 && !done; turns += 1) await tick();
  return done;
}

const action = (id: string) => ({ id, org_id: 'org', approval_status: 'pending', approval_tier: 'quick' });

test('a save and a Needs-you read at once write one event', async () => {
  const { sync, committed, log, emits } = world();
  await Promise.all([sync(action('a1'), { deliver: false }), sync(action('a1'), { deliver: false, reviewers: ['requester'] })]);
  assert.equal(committed.events.length, 1);
  assert.deepEqual(committed.items.map((item) => [item.user_id, item.state, item.event_count, item.version]), [['requester', 'open_unseen', 1, 1]]);
  assert.deepEqual(emits(), ['emit attention:new requester']);
  assert.equal(log.some((line) => line.startsWith('push ')), false);
  assert.deepEqual(log.filter((line) => line.startsWith('lock ')).map((line) => line.slice(5)), ['approval-attention:org:a1', 'approval-attention:org:a1']);
});

for (const [name, change] of Object.entries({
  seen: { state: 'open_seen', seen_at: 'then' },
  acknowledged: { state: 'acknowledged', acknowledged_at: 'then' },
  snoozed: { state: 'snoozed', snoozed_until: 'later' },
  resolved: { state: 'resolved', resolved_at: 'then', resolution: 'done' },
})) {
  test(`a raise that looked before the item existed leaves a ${name} item as it is`, async () => {
    const { sync, committed, holds, emits } = world();
    const late = gate();
    holds.read = late.hold;
    const second = sync(action('a1'), { deliver: false });
    await late.arrived;
    await sync(action('a1'), { deliver: false });
    Object.assign(committed.items[0]!, change, { version: 2 });
    const kept = { ...committed.items[0]! };
    late.open();
    await second;
    assert.deepEqual(committed.items, [kept]);
    assert.equal(committed.events.length, 1);
    assert.equal(emits().length, 1);
  });
}

test('one action being raised does not hold up another', async () => {
  const { sync, committed, holds } = world();
  const slow = gate();
  holds.write = { ...slow.hold, actionId: 'a1' };
  let finished = false;
  const first = sync(action('a1'), { deliver: false }).then(() => { finished = true; });
  await slow.arrived;
  await sync(action('a2'), { deliver: false });
  assert.equal(finished, false);
  assert.deepEqual(committed.items.map((item) => item.source_id), ['a2']);
  slow.open();
  await first;
  assert.equal(committed.items.length, 2);
});

test('with nothing to write it reads as before: no transaction, no lock, no extra statement', async () => {
  const { sync, committed, log } = world(['owner', 'admin']);
  await sync(action('a1'), { deliver: false });
  assert.equal(committed.items.length, 2);
  log.length = 0;
  const again = await sync(action('a1'), { deliver: false });
  assert.deepEqual(log, ['select', 'select', 'select', 'select'], 'the event and the item, for each recipient');
  assert.equal(again.length, 2);
});

test('several reviewers are written under one lock, and only they hold an item', async () => {
  const { sync, committed, log, emits } = world(['owner', 'admin']);
  await Promise.all([sync(action('a1'), { deliver: false }), sync(action('a1'), { deliver: false })]);
  assert.deepEqual(committed.items.map((item) => [item.user_id, item.event_count]).sort(), [['admin', 1], ['owner', 1]]);
  assert.equal(committed.events.length, 2);
  assert.equal(emits().length, 2);
  assert.equal(log.filter((line) => line === 'write item').length, 2);
});

test('a failed write leaves nothing and sends nothing, and the next raise writes it', async () => {
  const { sync, committed, holds, emits } = world();
  holds.failEvent = true;
  await assert.rejects(sync(action('a1'), { deliver: false }), /event refused/);
  assert.deepEqual(committed, { items: [], events: [] });
  assert.deepEqual(emits(), []);
  holds.failEvent = false;
  await sync(action('a1'), { deliver: false });
  assert.equal(committed.items.length, 1);
});

test('the event and the push go out only after the commit', async () => {
  const { sync, log } = world();
  await sync(action('a1'));
  const at = (line: string) => log.indexOf(line);
  assert.ok(at('commit') > 0);
  assert.ok(at('emit attention:new requester') > at('commit'));
  assert.ok(at('push requester') > at('commit'));
});

test('an item from before events were kept is written once by two raises at once', async () => {
  const { sync, committed } = world();
  committed.items.push({ id: 'old', org_id: 'org', user_id: 'requester', dedupe_key: 'approval:a1', source_id: 'a1', state: 'open_seen', event_count: 1, version: 1 });
  await Promise.all([sync(action('a1'), { deliver: false }), sync(action('a1'), { deliver: false })]);
  assert.deepEqual(committed.items.map((item) => [item.event_count, item.version]), [[2, 2]], 'as one raise writes it');
  assert.equal(committed.events.length, 1);
});

for (const [name, change] of Object.entries({
  rejected: { approval_status: 'rejected' },
  approved: { approval_status: 'approved' },
  expired: { approval_status: 'expired' },
  'moved to the auto tier': { approval_tier: 'auto' },
})) {
  test(`an action ${name} after the raise looked and before it wrote gets no item, event or push`, async () => {
    const { sync, decide, committed, holds, emits, log } = world();
    const late = gate();
    holds.lock = late.hold;
    const raising = sync(action('a1'));
    await late.arrived;
    assert.equal(await settled(decide('a1', change)), true, 'the decision commits while the raise has not written');
    late.open();
    assert.deepEqual(await raising, []);
    assert.deepEqual(committed, { items: [], events: [] });
    assert.deepEqual(emits(), []);
    assert.equal(log.some((line) => line.startsWith('push ')), false);
  });
}

test('a decision that arrives while the raise writes waits for it, then closes what it wrote', async () => {
  const { sync, decide, committed, holds, open } = world();
  const slow = gate();
  holds.write = { ...slow.hold, actionId: 'a1' };
  const raising = sync(action('a1'), { deliver: false });
  await slow.arrived;
  const deciding = decide('a1', { approval_status: 'rejected' });
  assert.equal(await settled(deciding), false, 'the action row is held until the raise commits');
  slow.open();
  await Promise.all([raising, deciding]);
  assert.equal(committed.items.length, 1);
  assert.deepEqual(open(), [], 'no rejected action keeps an open item');
});

test('removing the reviewer while the raise writes leaves neither side waiting', async () => {
  const { sync, decide, holds, open } = world();
  const slow = gate();
  holds.write = { ...slow.hold, actionId: 'a1' };
  const raising = sync(action('a1'), { deliver: false });
  await slow.arrived;
  const removing = decide('a1', { approval_status: 'rejected' }, 'requester');
  await settled(removing);
  slow.open();
  assert.equal(await settled(Promise.all([raising, removing])), true, 'both finish');
  assert.deepEqual(open(), []);
});

test('a write locks the accounts, then the action, then writes; one statement each', async () => {
  const { sync, log } = world(['owner', 'admin']);
  await sync(action('a1'), { deliver: false });
  assert.deepEqual(log.filter((line) => /^(begin|lock |for |write |commit)/.test(line)),
    ['begin', 'lock approval-attention:org:a1', 'for key share users', 'for share actions',
      'write item', 'write event', 'write item', 'write event', 'commit']);
});
