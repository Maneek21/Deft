import { isIP, isIPv6 } from 'node:net';

export type Limit = { max: number; windowMs: number };

/**
 * Counts per key in fixed windows, in memory. When too many keys are tracked, the oldest are forgotten: the relay
 * then limits less, and never runs out of memory.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; ends: number }>();
  private readonly limit: Limit;
  private readonly maxKeys: number;

  constructor(limit: Limit, maxKeys = 50_000) {
    this.limit = limit;
    this.maxKeys = maxKeys;
  }

  /** Counts one use. Returns 0 when it is allowed, else the seconds to wait. */
  take(key: string, now: number): number {
    let window = this.windows.get(key);
    if (!window || window.ends <= now) {
      // Set again at the end, so the map stays in the order the windows end.
      this.windows.delete(key);
      window = { count: 0, ends: now + this.limit.windowMs };
      this.windows.set(key, window);
      for (const [oldest, { ends }] of this.windows) {
        if (ends > now && this.windows.size <= this.maxKeys) break;
        this.windows.delete(oldest);
      }
    }
    window.count += 1;
    return window.count > this.limit.max ? Math.max(1, Math.ceil((window.ends - now) / 1000)) : 0;
  }
}

/**
 * The caller's address. X-Forwarded-For counts only for the number of proxies the operator runs in front: each adds
 * one entry at the end, so the entry that many from the end is the one the outermost of them saw.
 */
export function callerAddress(peer: string | undefined, forwardedFor: string | undefined, proxies: number): string {
  const chain = (forwardedFor ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const seen = proxies > 0 ? chain[chain.length - proxies] : undefined;
  // An entry that is not an address (one with a port, say) could differ every time and escape the limit.
  return limitKey(seen && isIP(seen) ? seen : peer ?? 'unknown');
}

/** One IPv6 customer has a whole /64, so that counts as one address. */
function limitKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!isIPv6(address)) return address.slice(0, 64);
  const [head = '', tail] = address.split('%')[0]!.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}
