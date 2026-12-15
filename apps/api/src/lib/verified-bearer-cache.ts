/**
 * A bounded, short-lived, per-process record of bearer tokens that already
 * passed a bcrypt compare against a stored hash.
 *
 * The record never grants access by itself. A caller looks an entry up, reads
 * the credential row fresh from the database with its normal filters, and
 * skips the bcrypt compare only when that fresh row is the same row and its
 * stored hash string is byte-identical to the hash that matched. A bcrypt
 * compare of the same bearer against the same hash string always returns the
 * same answer, so skipping it cannot change any result. Anything else (row
 * gone, hash changed, entry expired) drops the entry and runs the full path.
 *
 * Rules:
 * - Keys are sha256(bearer). The bearer itself is never stored.
 * - An entry is written only after a successful compare. Failures, unknown
 *   bearers and OAuth tokens are never recorded.
 * - Nothing here logs, throws or reports a bearer, key or hash.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Which table the matched row lives in. Entries of one kind never satisfy the other. */
export type VerifiedBearerKind = 'mcp_token' | 'agent_employee';

type Entry = {
  kind: VerifiedBearerKind;
  rowId: string;
  storedHash: Buffer;
  expiresAt: number;
};

export type VerifiedBearerCacheStats = {
  size: number;
  hits: number;
  misses: number;
};

export const VERIFIED_BEARER_CACHE_MAX_ENTRIES = 1000;
/**
 * Five minutes. Correctness does not depend on the TTL, because every request
 * re-reads the row and requires the identical stored hash; the TTL only bounds
 * how long a key and hash stay in memory and how often a long-lived bearer is
 * re-verified with a full compare. Agents call every few seconds, so five
 * minutes keeps nearly every call on the cheap path.
 */
export const VERIFIED_BEARER_CACHE_TTL_MS = 5 * 60 * 1000;

export function verifiedBearerKey(bearer: string): string {
  return createHash('sha256').update(bearer, 'utf8').digest('hex');
}

/** Constant-time equality of two stored hash strings, with a length check first. */
export function sameStoredHash(a: Buffer, b: string): boolean {
  const other = Buffer.from(b, 'utf8');
  if (a.length !== other.length) return false;
  return timingSafeEqual(a, other);
}

export class VerifiedBearerCache {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private hits = 0;
  private misses = 0;

  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? VERIFIED_BEARER_CACHE_MAX_ENTRIES);
    this.ttlMs = Math.max(1, options.ttlMs ?? VERIFIED_BEARER_CACHE_TTL_MS);
    this.now = options.now ?? Date.now;
  }

  /**
   * The row id whose stored hash this bearer matched, if a live entry of this
   * kind exists. The caller must still read that row fresh and call
   * `confirm` with its stored hash before skipping the compare.
   */
  candidate(key: string, kind: VerifiedBearerKind): string | null {
    const entry = this.entries.get(key);
    // An entry of the other kind belongs to the other path: leave it alone.
    if (!entry || entry.kind !== kind) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.rowId;
  }

  /**
   * True only when a live entry of this kind names `rowId` and its hash is
   * byte-identical to `freshStoredHash`. Any other outcome drops an entry of
   * this kind; an entry of the other kind is left alone.
   * A true result counts one hit; the caller counts the compare loop it then
   * runs as a miss.
   */
  confirm(key: string, kind: VerifiedBearerKind, rowId: string, freshStoredHash: string | null | undefined): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== kind) return false;
    const ok = Boolean(
      entry.expiresAt > this.now()
      && entry.rowId === rowId
      && typeof freshStoredHash === 'string'
      && sameStoredHash(entry.storedHash, freshStoredHash),
    );
    if (!ok) {
      this.entries.delete(key);
      return false;
    }
    // Least recently used goes first on eviction; the expiry is not extended.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return true;
  }

  /** Count a bcrypt compare loop that ran because no usable entry existed. */
  recordMiss(): void {
    this.misses += 1;
  }

  /** Call only right after a successful bcrypt compare of this bearer against `storedHash`. */
  remember(key: string, kind: VerifiedBearerKind, rowId: string, storedHash: string): void {
    this.entries.delete(key);
    this.entries.set(key, {
      kind,
      rowId,
      storedHash: Buffer.from(storedHash, 'utf8'),
      expiresAt: this.now() + this.ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  forget(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats(): VerifiedBearerCacheStats {
    return { size: this.entries.size, hits: this.hits, misses: this.misses };
  }
}
