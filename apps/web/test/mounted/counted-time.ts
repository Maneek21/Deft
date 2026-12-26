/**
 * lib/time as it is, counting each time a message's row is drawn: a row that names its sender asks once for the
 * tooltip of its time, by the time the message was sent.
 */
export * from '../../src/lib/time';
import { formatTimeWithSenderZone as real } from '../../src/lib/time';

const drawn: Record<string, number> = {};
(globalThis as { __drawn?: typeof drawn }).__drawn = drawn;

export function formatTimeWithSenderZone(...args: Parameters<typeof real>): string {
  drawn[args[0]] = (drawn[args[0]] ?? 0) + 1;
  return real(...args);
}
