// Bounded in-app history stack of visited `/d/<id>` documents for
// Cmd/Ctrl+[ (back) and Cmd/Ctrl+] (forward).

const MAX_HISTORY = 50;

/**
 * Normalizes a Next.js pathname to `/d/<id>` (stripping query/hash/trailing
 * slash), or returns null if the pathname is not a document route.
 */
export function normalizeDocumentPath(pathname: string): string | null {
  if (typeof pathname !== 'string') return null;
  const trimmed = pathname.trim();
  if (!trimmed.startsWith('/d/') || trimmed.startsWith('//')) return null;
  const rest = trimmed.slice(3);
  const end = rest.search(/[/?#]/);
  const segment = end === -1 ? rest : rest.slice(0, end);
  if (!segment) return null;
  if (end !== -1 && rest[end] === '/') {
    const after = rest.slice(end + 1);
    if (after && !after.startsWith('?') && !after.startsWith('#')) return null;
  }
  return `/d/${segment}`;
}

export class DocumentHistoryStack {
  private entries: string[] = [];
  private index = -1;
  private pendingTarget: string | null = null;
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_HISTORY) {
    this.maxEntries = Math.max(2, maxEntries);
  }

  /** Records a navigation to `pathname` if it is a `/d/<id>` document route. */
  visit(pathname: string): void {
    const normalized = normalizeDocumentPath(pathname);
    if (!normalized) return;

    if (this.pendingTarget === normalized) {
      this.pendingTarget = null;
      return;
    }
    this.pendingTarget = null;

    if (this.index >= 0 && this.entries[this.index] === normalized) {
      return;
    }

    // Standard history semantics: visiting a new doc drops any forward stack.
    if (this.index < this.entries.length - 1) {
      this.entries = this.entries.slice(0, this.index + 1);
    }

    this.entries.push(normalized);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    this.index = this.entries.length - 1;
  }

  /** Moves one step backward and returns the target document path, or null. */
  back(): string | null {
    if (this.index <= 0) return null;
    this.index -= 1;
    const target = this.entries[this.index] ?? null;
    this.pendingTarget = target;
    return target;
  }

  /** Moves one step forward and returns the target document path, or null. */
  forward(): string | null {
    if (this.index < 0 || this.index >= this.entries.length - 1) return null;
    this.index += 1;
    const target = this.entries[this.index] ?? null;
    this.pendingTarget = target;
    return target;
  }

  canBack(): boolean {
    return this.index > 0;
  }

  canForward(): boolean {
    return this.index >= 0 && this.index < this.entries.length - 1;
  }

  current(): string | null {
    return this.index >= 0 ? (this.entries[this.index] ?? null) : null;
  }

  /** Clears history (called on sign-out / workspace switch so prior sessions' docs never leak). */
  reset(): void {
    this.entries = [];
    this.index = -1;
    this.pendingTarget = null;
  }
}
