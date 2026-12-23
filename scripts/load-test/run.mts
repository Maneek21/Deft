/**
 * Loads one running version of Deft with up to 25 signed-in people and writes what it measured as JSON.
 * Start the server first: scripts/load-test/server.sh up. Only an address of this machine is accepted.
 *
 *   pnpm exec tsx scripts/load-test/run.mts --requests c344e46 --out result.json
 *     [--api http://127.0.0.1:3401] [--probe http://127.0.0.1:3402] [--database URL] [--seed 1] [--seconds 60] [--label NAME]
 *     [--people 25] [--mixed MINUTES [--at MINUTE 'COMMAND']...]
 *
 * Phases of --seconds each: idle, light chat, busy chat, room switching, board with status changes, Inbox badge.
 * What people do comes from --seed; actions keep their time even when the server is behind, as people do.
 *
 * With --mixed one phase takes the place of the six: a normal working mix (mixed.mts), measured per minute. --at runs a
 * local shell command at that minute while the load goes on. The result is written every minute, so Ctrl-C keeps it.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as timer } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readTable, Tab, type Recorder } from './browser.mjs';
import { connectDatabase, DEFAULT_DATABASE, LARGE_ROOM, loopbackUrl, PASSWORD, personEmail, random, reconnectingDatabase, type Row } from './common.mjs';
import { highest, HIDDEN_MS, HOME_SHARE, MINUTE_MS, MIXED_FORMAT, mixedSchedule, Minutes, parseRunOptions, VISIBLE_MS, type Step } from './mixed.mjs';
import { round, summarize } from './stats.mjs';

/** People with the large room open; the others share a few smaller rooms. */
const IN_LARGE_ROOM = 15;
const ON_BOARD = 12;
const LIGHT_MESSAGE_EVERY_MS = 2_000;
const BUSY_MESSAGES_PER_SECOND = 3;
const REPLY_SHARE = 0.2;
const SWITCH_EVERY_MS = 15_000;
const STATUS_CHANGE_EVERY_MS = 3_000;
const BOARD_LEFT_EVERY_MS = 20_000;
const BADGE_MESSAGE_EVERY_MS = 1_000;
const DRAIN_LIMIT_MS = 40_000;
const DATABASE_CONTAINER = 'deft-load-test-db';
/** Often enough to see a queue that builds up and goes within a minute. */
const READING_EVERY_MS = 10_000;
/** Longer than the restart of a container: after this long without any answer the server is taken for dead. */
const DEAD_AFTER_MS = 120_000;

const { options, out, requests, seed, seconds, people, minutes, commands } = parseRunOptions(process.argv.slice(2));
const api = loopbackUrl(options.get('api') ?? 'http://127.0.0.1:3401');
const probe = loopbackUrl(options.get('probe') ?? 'http://127.0.0.1:3402');
const table = readTable(requests);
const next = random(seed);
const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const databaseUrl = options.get('database') ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE;
const database = minutes ? reconnectingDatabase(databaseUrl) : await connectDatabase(databaseUrl);

const METRICS = ['send', 'seenByOthers', 'openRoom', 'openRoomComplete', 'board', 'badge', 'statusChange'] as const;
type Metric = (typeof METRICS)[number];
type Phase = {
  name: string; from: number; to: number; samples: Record<Metric, number[]>;
  requests: Map<string, number[]>; errors: Map<string, number>;
};
const phases: Phase[] = [];
const phaseAt = (time: number) => phases.find((phase) => time >= phase.from && time < phase.to);
const count = (phase: Phase, error: string) => { phase.errors.set(error, (phase.errors.get(error) ?? 0) + 1); };

/** The figures of a mixed run; null in the six phases. */
let perMinute: Minutes | null = null;
/** Since when no request was answered; null while the server answers. */
let silentSince: number | null = null;
const sample = (metric: Metric, at: number, ms: number) => {
  if (perMinute) perMinute.sample(metric, at, ms); else phaseAt(at)?.samples[metric].push(ms);
};

type Sent = { at: number; sender: Tab; room: string; expected: Set<Tab> };
/** By number, which is in the text. A mixed run forgets them minute by minute. */
const sent = new Map<number, Sent>();
let messages = 0;
/** How often somebody with the room open did not see a message. */
const notSeen = (list: readonly Sent[]) => list
  .reduce((sum, { expected, room }) => sum + [...expected].filter((tab) => tab.room === room).length, 0);

const recorder: Recorder = {
  request(name, startedAt, ms, error) {
    if (perMinute) {
      silentSince = error === 'timeout' || error === 'connection' ? silentSince ?? startedAt : null;
      perMinute.request(name, startedAt, ms, error);
      if (name.startsWith(table.badge) && !error) sample('badge', startedAt, ms);
      return;
    }
    const phase = phaseAt(startedAt);
    if (!phase) return;
    if (error) count(phase, `${name} ${error}`);
    const list = phase.requests.get(name) ?? [];
    list.push(ms);
    phase.requests.set(name, list);
    if (name.startsWith(table.badge) && !error) phase.samples.badge.push(ms);
  },
  event(tab, event, payload) {
    if (event !== 'message:new') return;
    const message = sent.get(Number(/load-(\d+)/.exec(String(payload.content))?.[1] ?? -1));
    if (!message || message.sender === tab) return;
    message.expected.delete(tab);
    sample('seenByOthers', message.at, performance.now() - message.at);
  },
};
const tabs = Array.from({ length: people }, (_, index) => new Tab(index, api, table, recorder));

const WORDS = 'can you look at the new draft before lunch and tell me whether the second part still makes sense to you'.split(' ');
/** The ids of messages sent to a room, to reply to. */
const roots = new Map<string, string[]>();

async function send(sender: Tab, room: string, start = '', canReply = false): Promise<void> {
  const number = messages;
  messages += 1;
  const parents = roots.get(room) ?? [];
  const parent = canReply && parents.length > 0 && next() < REPLY_SHARE ? pick(parents) : null;
  const text = `<p>${start}${Array.from({ length: 6 + Math.floor(next() * 15) }, () => pick(WORDS)).join(' ')} load-${number}</p>`;
  const at = performance.now();
  sent.set(number, { at, sender, room, expected: new Set(tabs.filter((tab) => tab !== sender && tab.room === room)) });
  const answer = await sender.send('POST', `/api/messages/${room}`, { content: text, file_ids: [], ...(parent ? { parent_id: parent } : {}) },
    { 'Idempotency-Key': randomUUID() });
  if (answer.status !== 201) return;
  sample('send', at, answer.ms);
  if (!parent) roots.set(room, [...parents, (answer.json() as { id: string }).id].slice(-20));
}

async function openRoom(tab: Tab, room: string): Promise<void> {
  const at = performance.now();
  const { shown: seenAfter, settled } = await tab.openRoom(room);
  if (seenAfter !== null) sample('openRoom', at, seenAfter);
  sample('openRoomComplete', at, settled);
}
async function openBoard(tab: Tab, project: string): Promise<void> {
  const at = performance.now();
  const { shown: seenAfter } = await tab.openBoard(project);
  if (seenAfter !== null) sample('board', at, seenAfter);
}

type Task = { id: string; status: string; updated_at: string };
const NEXT_STATUS: Record<string, string> = { backlog: 'todo', todo: 'in_progress', in_progress: 'in_review', in_review: 'done' };
/** A long run would finish every task: a finished one is opened again. */
const TAKEN_UP_AGAIN = 'in_progress';
async function changeStatus(tab: Tab, task: Task): Promise<void> {
  const at = performance.now();
  const answer = await tab.send('PATCH', `/api/tasks/${task.id}`, { status: NEXT_STATUS[task.status] ?? TAKEN_UP_AGAIN, expected_updated_at: task.updated_at });
  if (answer.status !== 200) {
    // The change may have been made without an answer: a long run would be refused on this task from now on.
    const now = perMinute ? await tab.send('GET', `/api/tasks/${task.id}`) : null;
    if (now?.status === 200) Object.assign(task, now.json());
    return;
  }
  sample('statusChange', at, answer.ms);
  Object.assign(task, answer.json());
}

type Action = { at: number; act: () => Promise<void> | void };
const every = (interval: number, act: (index: number) => Promise<void> | void, first = interval / 2): Action[] => Array
  .from({ length: Math.max(0, Math.ceil((seconds * 1000 - first) / interval)) }, (_, index) => ({ at: first + index * interval, act: () => act(index) }));

/** People look away and come back, each at another time. */
const lookAway = (): Action[] => tabs.flatMap((tab, index) => {
  const cycle = VISIBLE_MS + HIDDEN_MS;
  const offset = (index * cycle) / people;
  return Array.from({ length: Math.ceil((seconds * 1000) / cycle) + 1 }, (_, turn) => turn * cycle - offset).flatMap((start) => [
    { at: start, act: () => { if (!tab.visible) tab.show(); } }, { at: start + VISIBLE_MS, act: () => tab.hide() },
  ]);
});

type Usage = {
  cpuSeconds: number; peakRssBytes: number; peakHeapBytes: number; connectionWaitsMs: number[];
  connections: { averageInUse: number; peakInUse: number; peakWaiting: number };
  loopDelayMs: { p50: number; p95: number; p99: number; max: number };
};
/** What the API used since the last call (probe.cjs). */
async function usage(signal?: AbortSignal): Promise<Usage> {
  const answer = await fetch(probe, { redirect: 'error', signal });
  return await answer.json() as Usage;
}
/** Processor seconds of the database container since it started, from either version of cgroups; null without docker. */
async function databaseCpu(): Promise<number | null> {
  try {
    const { stdout: text } = await promisify(execFile)('docker', ['exec', DATABASE_CONTAINER, 'sh', '-c',
      'cat /sys/fs/cgroup/cpu.stat 2>/dev/null | grep usage_usec || cat /sys/fs/cgroup/cpuacct/cpuacct.usage'], { timeout: 10_000 });
    return text.startsWith('usage_usec') ? Number(text.split(' ')[1]) / 1e6 : Number(text) / 1e9;
  } catch { return null; }
}

type Statement = { query: string; calls: number; ms: number; planMs: number };
const allStatements = new Map<string, Statement>();
const forgetStatements = () => database.query('SELECT pg_stat_statements_reset()');
const shown = ({ query, calls, ms, planMs }: Statement): Statement => ({ query: query.slice(0, 1_500), calls, ms: round(ms), planMs: round(planMs) });
/** The statements since the last reset. Their time is planning and execution together: planning can be the larger part. */
async function takeStatements(): Promise<{ statements: number; ms: number; planMs: number; top: Statement[] }> {
  const { rows } = await database.query(`
    SELECT queryid::text AS id, regexp_replace(query, '\\s+', ' ', 'g') AS query, sum(calls)::float8 AS calls,
      sum(total_plan_time + total_exec_time)::float8 AS ms, sum(total_plan_time)::float8 AS plan
    FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query NOT LIKE '%pg_stat_statements%'
    GROUP BY 1, 2 ORDER BY ms DESC`);
  await forgetStatements();
  const list = (rows as Row[]).map((row) => ({ id: String(row.id), query: String(row.query), calls: Number(row.calls), ms: Number(row.ms), planMs: Number(row.plan) }));
  for (const { id, ...statement } of list) {
    const total = allStatements.get(id) ?? { query: statement.query, calls: 0, ms: 0, planMs: 0 };
    allStatements.set(id, { ...total, calls: total.calls + statement.calls, ms: total.ms + statement.ms, planMs: total.planMs + statement.planMs });
  }
  return {
    statements: list.reduce((sum, { calls }) => sum + calls, 0), ms: list.reduce((sum, { ms }) => sum + ms, 0),
    planMs: list.reduce((sum, { planMs }) => sum + planMs, 0), top: list.slice(0, 10).map(shown),
  };
}
const receivedBytes = () => tabs.reduce((sum, tab) => sum + tab.takeReceivedBytes(), 0);

/** Until every request is answered, so that a phase does not load the next one. */
async function drain(): Promise<void> {
  const until = performance.now() + DRAIN_LIMIT_MS;
  // Events still lead to requests for a moment.
  await sleep(1_500);
  while (performance.now() < until && tabs.some((tab) => tab.inFlight > 0)) await sleep(100);
}

const ownLoop = monitorEventLoopDelay({ resolution: 10 });
ownLoop.enable();

async function runPhase(name: string, actions: Action[]): Promise<Row> {
  await drain();
  await usage();
  await forgetStatements();
  receivedBytes();
  ownLoop.reset();
  const databaseBefore = await databaseCpu();
  const from = performance.now();
  const samples = Object.fromEntries(METRICS.map((metric) => [metric, []])) as unknown as Phase['samples'];
  const phase: Phase = { name, from, to: from + seconds * 1000, samples, requests: new Map(), errors: new Map() };
  phases.push(phase);
  const running: Promise<void>[] = [];
  for (const action of actions.filter(({ at }) => at < seconds * 1000).sort((a, b) => a.at - b.at)) {
    const wait = from + action.at - performance.now();
    if (wait > 0) await sleep(wait);
    running.push(Promise.resolve(action.act()));
  }
  await sleep(Math.max(0, phase.to - performance.now()));
  await drain();
  await Promise.all(running);
  const measured = (performance.now() - from) / 1000;
  const used = await usage();
  const databaseAfter = await databaseCpu();
  const statements = await takeStatements();
  const missed = notSeen([...sent.values()].filter(({ at }) => phaseAt(at) === phase));
  if (missed > 0) phase.errors.set('message not seen', missed);
  const handled = [...phase.requests.values()].reduce((sum, list) => sum + list.length, 0);
  console.log(`${name}: ${round(measured)} s, ${handled} requests, ${[...phase.errors.values()].reduce((sum, value) => sum + value, 0)} errors`);
  return {
    seconds: round(measured),
    milliseconds: Object.fromEntries(METRICS.filter((metric) => samples[metric].length > 0).map((metric) => [metric, summarize(samples[metric])])),
    requests: handled,
    errors: [...phase.errors.values()].reduce((sum, value) => sum + value, 0),
    api: {
      cpuSeconds: round(used.cpuSeconds, 2), peakMemoryMb: round(used.peakRssBytes / 2 ** 20), peakHeapMb: round(used.peakHeapBytes / 2 ** 20),
      eventLoopDelayMs: Object.fromEntries(Object.entries(used.loopDelayMs).map(([key, value]) => [key, round(value)])),
      databaseConnectionWaitMs: summarize(used.connectionWaitsMs),
      sentMb: round(receivedBytes() / 2 ** 20, 2),
    },
    database: {
      cpuSeconds: databaseBefore === null || databaseAfter === null ? null : round(databaseAfter - databaseBefore, 2),
      statements: statements.statements, statementSeconds: round(statements.ms / 1000, 2), planningSeconds: round(statements.planMs / 1000, 2),
    },
    // Above a few milliseconds the load generator itself was late, and the times above are too long.
    generatorLoopDelayP99Ms: round(Math.max(0, ownLoop.percentile(99) / 1e6 - 10)),
    errorList: Object.fromEntries(phase.errors),
    requestList: Object.fromEntries([...phase.requests].map(([request, list]) => [request, summarize(list)] as const).sort(([, a], [, b]) => b.p95! - a.p95!)),
    topStatements: statements.top,
  };
}

type Command = { minute: number; command: string; startSecond: number; endSecond: number | null; exitCode: number | null };
/** Starts a command beside the load. It has its own process group, so that Ctrl-C ends the run and not a backup. */
function startCommand(minute: number, command: string, second: () => number): Command {
  const entry: Command = { minute, command, startSecond: second(), endSecond: null, exitCode: null };
  console.log(`Minute ${minute}: ${command}`);
  const child = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  const over = (exitCode: number | null) => {
    entry.endSecond = second();
    entry.exitCode = exitCode;
    console.log(`Ended after ${round(entry.endSecond - entry.startSecond)} s with exit code ${exitCode}: ${command}`);
  };
  child.on('error', () => over(null));
  child.on('exit', over);
  return entry;
}

const READING = ['connections', 'active', 'waitingForLock', 'jobsWaiting', 'oldestJobSeconds'];
/** What the database says now: its connections without this one, and the jobs that could start but have not. */
async function reading(): Promise<Record<string, number | null>> {
  const dueJob = `status = 'pending' AND run_at <= now() AT TIME ZONE 'UTC'`;
  const { rows } = await database.query(`
    SELECT count(*)::float8 AS connections, count(*) FILTER (WHERE state <> 'idle')::float8 AS active,
      count(*) FILTER (WHERE wait_event_type = 'Lock')::float8 AS "waitingForLock",
      (SELECT count(*)::float8 FROM job_queue WHERE ${dueJob}) AS "jobsWaiting",
      (SELECT coalesce(extract(epoch FROM (now() AT TIME ZONE 'UTC') - min(run_at)), 0)::float8 FROM job_queue WHERE ${dueJob}) AS "oldestJobSeconds"
    FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`);
  return rows[0] as Record<string, number | null>;
}

/** One long phase of everything at once. `home` is the room a person works in. */
async function runMixed(home: (tab: Tab) => string, large: string, project: string, tasks: Task[]): Promise<void> {
  const say = (tab: Tab) => send(tab, tab.room ?? home(tab), '', true);
  const act = async ({ person, kind }: Step): Promise<void> => {
    const tab = tabs[person]!;
    if (kind === 'away') { tab.hide(); return; }
    // Who does something is at the tab.
    if (!tab.visible) tab.show();
    if (kind === 'openRoom') {
      const others = tab.rooms.filter(({ id }) => id !== tab.room);
      await openRoom(tab, tab.room !== home(tab) && next() < HOME_SHARE ? home(tab) : pick(others).id);
    } else if (kind === 'openBoard') await openBoard(tab, project);
    else if (kind === 'moveCard') { if (tab.view === 'board') await changeStatus(tab, pick(tasks)); }
    else if (kind === 'say') await say(tab);
    else if (kind === 'direct') {
      const direct = tab.rooms.find(({ type }) => type.endsWith('dm'));
      await (direct ? send(tab, direct.id) : say(tab));
    } else if (kind === 'mention') {
      const others = tabs.filter((other) => other !== tab);
      await (others.length > 0 ? send(tab, large, `<@${pick(others).me}|person> `) : say(tab));
    }
  };

  const halt = new AbortController();
  /** Until a moment, or until the run is ended. */
  const until = (time: number) => timer(Math.max(0, time - performance.now()), undefined, { signal: halt.signal }).catch(() => undefined);
  const stop = () => { console.log('Stopping: waiting for the requests on their way'); halt.abort('stopped by hand'); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  // The terminal can be gone before the run has ended.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);
  for (const tab of tabs) tab.keepSignedIn(personEmail(tab.index), PASSWORD);

  const steps = mixedSchedule(seed, people, minutes!);
  const began: Command[] = [];
  const entries: Row[] = [];
  const startedAt = new Date().toISOString();
  await usage();
  sent.clear();
  receivedBytes();
  ownLoop.reset();
  let databaseBefore = await databaseCpu();
  const from = performance.now();
  const end = from + minutes! * MINUTE_MS;
  const figures = perMinute = new Minutes(from);
  const second = () => round((performance.now() - from) / 1000);
  const write = (complete: boolean) => writeFileSync(out, `${JSON.stringify({
    format: MIXED_FORMAT, label: options.get('label') ?? table.version, requests: table.version, seed, people, minutes, startedAt,
    complete, ...(complete ? {} : { incompleteBecause: halt.signal.aborted ? halt.signal.reason : 'the run was still going on' }), commands: began, perMinute: entries,
  }, null, 2)}\n`);
  /** The minute's requests are over: its figures join what was read at its end. */
  const close = (minute: number) => {
    const messagesOfMinute = [...sent].filter(([, { at }]) => figures.minuteOf(at) <= minute);
    const { errorList, ...rest } = figures.close(minute);
    Object.assign(entries[minute]!, rest, { messagesNotSeen: notSeen(messagesOfMinute.map(([, message]) => message)), errorList });
    for (const [number] of messagesOfMinute) sent.delete(number);
    const { all } = rest.milliseconds;
    console.log(`minute ${minute}: ${rest.requests} requests, ${rest.unanswered} unanswered, ${rest.failed} failed, median ${all!.p50} ms, p95 ${all!.p95} ms, max ${all!.max} ms`);
  };

  const play = async () => {
    for (const step of steps) {
      await until(from + step.at);
      if (halt.signal.aborted) return;
      act(step).catch((error: unknown) => console.error(`${step.kind} failed: ${String(error)}`));
    }
  };
  const runCommands = async () => {
    for (const { minute, command } of commands) {
      await until(from + minute * MINUTE_MS);
      if (halt.signal.aborted) return;
      began.push(startCommand(minute, command, second));
    }
  };
  let readings: Record<string, number | null>[] = [];
  const read = async () => {
    for (let at = from; at < end && !halt.signal.aborted; at = Math.max(at + READING_EVERY_MS, performance.now())) {
      await until(at);
      readings.push(await reading().catch(() => ({})));
      if (silentSince !== null && performance.now() - silentSince > DEAD_AFTER_MS) halt.abort('the server stopped answering');
    }
  };
  const measure = async () => {
    for (let minute = 0; minute < minutes! && !halt.signal.aborted; minute += 1) {
      const minuteBegan = performance.now();
      await until(from + (minute + 1) * MINUTE_MS);
      // Nothing starts to count after the last minute, whole or not.
      if (halt.signal.aborted || minute === minutes! - 1) figures.end = performance.now();
      const length = round((performance.now() - minuteBegan) / 1000);
      const { connections, active, waitingForLock, jobsWaiting, oldestJobSeconds } = highest(readings.splice(0), READING);
      const generatorDelay = round(Math.max(0, ownLoop.percentile(99) / 1e6 - 10));
      ownLoop.reset();
      const [used, databaseNow] = await Promise.all([usage(AbortSignal.timeout(10_000)).catch(() => null), databaseCpu()]);
      entries.push({
        minute, seconds: length,
        api: used && {
          cpuSeconds: round(used.cpuSeconds, 2), peakMemoryMb: round(used.peakRssBytes / 2 ** 20), peakHeapMb: round(used.peakHeapBytes / 2 ** 20),
          eventLoopDelayP99Ms: round(used.loopDelayMs.p99), sentMb: round(receivedBytes() / 2 ** 20, 2),
          databaseConnections: { averageInUse: round(used.connections.averageInUse, 2), peakInUse: used.connections.peakInUse, peakWaiting: used.connections.peakWaiting },
          databaseConnectionWaitMs: summarize(used.connectionWaitsMs),
        },
        database: {
          // A restarted container counts from zero again.
          cpuSeconds: databaseBefore === null || databaseNow === null ? null : round(databaseNow - (databaseNow < databaseBefore ? 0 : databaseBefore), 2),
          peakConnections: connections, peakActive: active, peakWaitingForLock: waitingForLock,
        },
        jobs: { peakWaiting: jobsWaiting, oldestWaitingSeconds: oldestJobSeconds === null ? null : round(oldestJobSeconds!) },
        generatorLoopDelayP99Ms: generatorDelay,
      });
      databaseBefore = databaseNow ?? databaseBefore;
      // Requests end within half a minute, so those of the minute before are over.
      if (minute > 0 && figures.end === Infinity) close(minute - 1);
      write(false);
    }
  };
  await Promise.all([play(), runCommands(), read(), measure()]);
  await drain();
  for (const { minute } of entries.slice(-2)) if (!('requests' in entries[minute as number]!)) close(minute as number);
  write(!halt.signal.aborted);
  for (const { command } of began.filter(({ endSecond }) => endSecond === null)) console.log(`Still running, no end in the result: ${command}`);
  console.log(`Wrote ${out} after ${Math.round(second())} s${halt.signal.aborted ? `. INCOMPLETE: ${halt.signal.reason}` : ''}`);
  if (halt.signal.aborted) process.exitCode = 1;
}

async function main(): Promise<void> {
  const began = performance.now();
  for (const tab of tabs) await tab.signIn(personEmail(tab.index), PASSWORD);
  await Promise.all(tabs.map(async (tab) => { await sleep(tab.index * 200); await tab.load(); }));

  const large = tabs[0]!.rooms.find(({ name }) => name === LARGE_ROOM)!.id;
  const shared = (tab: Tab) => tab.rooms.filter(({ type, id }) => (type === 'public' || type === 'private') && id !== large);
  const rest = tabs.slice(IN_LARGE_ROOM);
  // The rooms most of the others are in, so that somebody sees what is said there.
  const popular = [...new Set(rest.flatMap((tab) => shared(tab).map(({ id }) => id)))]
    .map((id) => ({ id, members: rest.filter((tab) => shared(tab).some((room) => room.id === id)).length }))
    .sort((a, b) => b.members - a.members || (a.id < b.id ? -1 : 1)).slice(0, 3).map(({ id }) => id);
  const place = (tab: Tab) => (tab.index < IN_LARGE_ROOM ? large : popular.find((id) => tab.rooms.some((room) => room.id === id)) ?? large);
  const settle = async () => {
    for (const tab of tabs) {
      if (!tab.visible) tab.show();
      if (tab.room !== place(tab)) { void tab.openRoom(place(tab)); await sleep(150); }
    }
    await drain();
  };
  const projects = (await tabs[0]!.send('GET', '/api/projects')).json() as { id: string; prefix: string }[];
  const project = projects.find(({ prefix }) => prefix === 'MAIN')!.id;
  const tasks = ((await tabs[0]!.send('GET', `/api/projects/${project}/tasks`)).json() as Task[])
    .map(({ id, status, updated_at }) => ({ id, status, updated_at })).sort((a, b) => (a.id < b.id ? -1 : 1));

  const results: Record<string, Row> = {};
  await settle();
  // Warm: every kind of request has run before anything is measured.
  for (const tab of tabs.slice(0, 5)) { await tab.openBoard(project); await tab.openRoom(place(tab)); await send(tab, place(tab)); }

  if (minutes) { await runMixed(place, large, project, tasks); return; }

  results.idle = await runPhase('idle', lookAway());

  const talk = () => { const tab = pick(tabs.filter(({ visible }) => visible)); return tab && send(tab, tab.room!, '', true); };
  await settle();
  results.lightChat = await runPhase('lightChat', [...lookAway(), ...every(LIGHT_MESSAGE_EVERY_MS, talk)]);

  const talkInLargeRoom = () => { const tab = pick(tabs.filter(({ visible, room }) => visible && room === large)); return tab && send(tab, large, '', true); };
  await settle();
  results.busyChat = await runPhase('busyChat', [...lookAway(), ...every(1000 / BUSY_MESSAGES_PER_SECOND, talkInLargeRoom)]);

  await settle();
  results.roomSwitching = await runPhase('roomSwitching', tabs.flatMap((tab) => every(SWITCH_EVERY_MS,
    () => openRoom(tab, pick(tab.rooms.filter(({ id }) => id !== tab.room)).id), (tab.index * SWITCH_EVERY_MS) / people)));

  await settle();
  const atBoard = tabs.slice(0, ON_BOARD);
  const open = () => tasks.filter(({ status }) => NEXT_STATUS[status]);
  results.taskBoard = await runPhase('taskBoard', [
    ...atBoard.flatMap((tab) => every(BOARD_LEFT_EVERY_MS, async (turn) => {
      if (turn > 0) { await openRoom(tab, place(tab)); await sleep(1_000); }
      await openBoard(tab, project);
    }, (tab.index * BOARD_LEFT_EVERY_MS) / ON_BOARD)),
    ...every(STATUS_CHANGE_EVERY_MS, () => {
      const people = atBoard.filter(({ view }) => view === 'board');
      return people.length > 0 ? changeStatus(pick(people), pick(open())) : undefined;
    }),
  ]);

  await settle();
  results.inboxBadge = await runPhase('inboxBadge', [...lookAway(), ...every(BADGE_MESSAGE_EVERY_MS, (index) => {
    const tab = pick(tabs);
    const direct = tab.rooms.find(({ type }) => type.endsWith('dm'));
    if (index % 2 === 0 && direct) return send(tab, direct.id);
    const other = pick(tabs.filter((candidate) => candidate !== tab));
    return other && send(tab, large, `<@${other.me}|person> `);
  })]);

  const top = [...allStatements.values()].sort((a, b) => b.ms - a.ms).slice(0, 10);
  writeFileSync(out, `${JSON.stringify({
    format: 'deft.load_test.v1', label: options.get('label') ?? table.version, requests: table.version, seed, secondsPerPhase: seconds, people, phases: results,
    topStatements: top.map(shown),
  }, null, 2)}\n`);
  console.log(`Wrote ${out} after ${Math.round((performance.now() - began) / 1000)} s`);
}

try { await main(); } finally {
  for (const tab of tabs) tab.close();
  await database.end();
  // A command of --at that still runs goes on without this process.
  if (minutes) process.exit();
}
