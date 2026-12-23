/** The long mixed run of run.mts: what people do and when, and the figures per minute. Pure, tested in mixed.test.mts. */
import { parseArguments, random } from './common.mjs';
import { summarize, type Summary } from './stats.mjs';

export const MOST_PEOPLE = 25;
export const MINUTE_MS = 60_000;
export const MIXED_FORMAT = 'deft.load_test.mixed.v1';

// Rates are for one person, so the load follows --people.
/** Mostly reading: a person looks at a room for a minute or two, then opens another screen. */
const SCREEN_EVERY_MS = 90_000;
/** The board is one screen in seven: tasks are looked at a few times an hour. */
const BOARD_SHARE = 1 / 7;
/** Who opens the board has a card to move, after finding it. */
const CARD_AFTER_MS = 20_000;
/** Twenty messages an hour each: a team that talks all day, far below the busy chat phase. */
const MESSAGE_EVERY_MS = 180_000;
/** One message in five is a direct one, which changes the other person's Inbox badge. */
const DIRECT_SHARE = 0.2;
/** One in ten mentions somebody, which changes the badge too. */
const MENTION_SHARE = 0.1;
/** Half of the rooms opened are the one the person works in, so that people meet there. */
export const HOME_SHARE = 0.5;
/** A tab is on screen for a while, then behind another window; coming back is a focus. */
export const VISIBLE_MS = 45_000;
export const HIDDEN_MS = 30_000;

export type Step = { at: number; person: number; kind: 'away' | 'back' | 'openRoom' | 'openBoard' | 'moveCard' | 'say' | 'direct' | 'mention' };

/** Everything people do in a mixed run, in order. The same seed, people and minutes give the same steps. */
export function mixedSchedule(seed: number, people: number, minutes: number): Step[] {
  const next = random(seed);
  const end = minutes * MINUTE_MS;
  const steps: Step[] = [];
  /** Moments about `interval` apart, half as far to one and a half times. */
  const moments = (interval: number) => {
    const times: number[] = [];
    for (let at = next() * interval; at < end; at += interval * (0.5 + next())) times.push(at);
    return times;
  };
  for (let person = 0; person < people; person += 1) {
    const add = (at: number, kind: Step['kind']) => { if (at >= 0 && at < end) steps.push({ at, person, kind }); };
    for (const at of moments(SCREEN_EVERY_MS)) {
      const board = next() < BOARD_SHARE;
      add(at, board ? 'openBoard' : 'openRoom');
      if (board) add(at + CARD_AFTER_MS, 'moveCard');
    }
    for (const at of moments(MESSAGE_EVERY_MS)) {
      const draw = next();
      add(at, draw < DIRECT_SHARE ? 'direct' : draw < DIRECT_SHARE + MENTION_SHARE ? 'mention' : 'say');
    }
    const cycle = VISIBLE_MS + HIDDEN_MS;
    for (let at = -(person * cycle) / people; at < end; at += cycle) { add(at, 'back'); add(at + VISIBLE_MS, 'away'); }
  }
  return steps.sort((a, b) => a.at - b.at);
}

type Bucket = { answered: number[]; requests: number; unanswered: number; failed: number; samples: Map<string, number[]>; errors: Map<string, number> };
export type MinuteFigures = {
  requests: number; unanswered: number; failed: number; milliseconds: Record<string, Summary>; errorList: Record<string, number>;
};

/**
 * Requests and times by the minute they started in. A minute is closed once its requests are over: only its figures
 * stay, and what still arrives for it is left out, so a long run does not grow in memory.
 */
export class Minutes {
  private readonly open = new Map<number, Bucket>();
  private closed = 0;
  /** Nothing that starts at this time or later counts. */
  end = Infinity;
  constructor(private readonly from: number) {}

  minuteOf(time: number): number { return Math.floor((time - this.from) / MINUTE_MS); }

  private bucket(time: number): Bucket | null {
    const minute = this.minuteOf(time);
    if (minute < this.closed || time >= this.end) return null;
    const found = this.open.get(minute) ?? { answered: [], requests: 0, unanswered: 0, failed: 0, samples: new Map(), errors: new Map() };
    this.open.set(minute, found);
    return found;
  }
  /** `error` is a status when the server answered with one, otherwise the reason why no answer came. */
  request(name: string, startedAt: number, ms: number, error: string | null): void {
    const bucket = this.bucket(startedAt);
    if (!bucket) return;
    bucket.requests += 1;
    if (!error) { bucket.answered.push(ms); return; }
    if (/^\d+$/.test(error)) bucket.failed += 1; else bucket.unanswered += 1;
    const key = `${name} ${error}`;
    bucket.errors.set(key, (bucket.errors.get(key) ?? 0) + 1);
  }
  sample(metric: string, at: number, ms: number): void {
    const samples = this.bucket(at)?.samples;
    if (!samples) return;
    if (!samples.has(metric)) samples.set(metric, []);
    samples.get(metric)!.push(ms);
  }
  /** The figures of a minute; it and those before it are over. */
  close(minute: number): MinuteFigures {
    const bucket = this.open.get(minute);
    this.closed = Math.max(this.closed, minute + 1);
    for (const key of this.open.keys()) if (key <= minute) this.open.delete(key);
    return {
      requests: bucket?.requests ?? 0, unanswered: bucket?.unanswered ?? 0, failed: bucket?.failed ?? 0,
      // Only answered requests have a time: read it together with the two counts above.
      milliseconds: { all: summarize(bucket?.answered ?? []), ...Object.fromEntries([...(bucket?.samples ?? [])].map(([metric, list]) => [metric, summarize(list)])) },
      errorList: Object.fromEntries(bucket?.errors ?? []),
    };
  }
}

/** The highest value of each name; null when it was never measured. */
export function highest(readings: readonly Record<string, number | null>[], names: readonly string[]): Record<string, number | null> {
  return Object.fromEntries(names.map((name) => {
    const values = readings.flatMap((reading) => reading[name] ?? []);
    return [name, values.length > 0 ? Math.max(...values) : null];
  }));
}

export type AtCommand = { minute: number; command: string };
export type RunOptions = {
  options: Map<string, string>; out: string; requests: string; seed: number; seconds: number; people: number;
  /** Minutes of the mixed run; null for the six phases. */
  minutes: number | null; commands: AtCommand[];
};
const USAGE = `Usage: run.mts --requests <name> --out <file> [--api URL] [--probe URL] [--database URL] [--seed N] [--label NAME]
  [--people 1-${MOST_PEOPLE}] [--seconds 1-80 | --mixed 1-120 [--at MINUTE 'COMMAND']...]`;

/** The options of run.mts. `--at` takes two values and can be repeated; the others are as in common.mts. */
export function parseRunOptions(argv: readonly string[]): RunOptions {
  const fail = (reason: string) => new Error(`${reason}\n${USAGE}`);
  const others: string[] = [];
  const commands: AtCommand[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--at') { others.push(argv[index]!); continue; }
    const [minute, command] = [argv[index + 1], argv[index + 2]];
    if (!minute || !/^\d+(\.\d+)?$/.test(minute) || !command?.trim()) throw fail(`--at needs a minute and one quoted command`);
    commands.push({ minute: Number(minute), command });
    index += 2;
  }
  const { options, rest } = parseArguments(others);
  const [out, requests] = [options.get('out'), options.get('requests')];
  const seed = Number(options.get('seed') ?? 1);
  const seconds = Number(options.get('seconds') ?? 60);
  const people = Number(options.get('people') ?? MOST_PEOPLE);
  const minutes = options.has('mixed') ? Number(options.get('mixed')) : null;
  if (!out || !requests || !Number.isSafeInteger(seed) || !(seconds > 0 && seconds <= 80)) throw fail('An option is missing or wrong');
  if (!(Number.isInteger(people) && people >= 1 && people <= MOST_PEOPLE)) throw fail(`--people must be 1 to ${MOST_PEOPLE}`);
  if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 120)) throw fail('--mixed must be 1 to 120 minutes');
  if (minutes !== null && options.has('seconds')) throw fail('--seconds is for the six phases, not for --mixed');
  if (options.has('at') || (commands.length > 0 && rest.length > 0)) throw fail(`Write --at MINUTE 'COMMAND', the command in quotes`);
  if (commands.some(({ minute }) => minute >= (minutes ?? 0))) throw fail('--at needs --mixed and a minute within it');
  return { options, out, requests, seed, seconds, people, minutes, commands: commands.sort((a, b) => a.minute - b.minute) };
}
