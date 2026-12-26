/**
 * Which messages of one chat are the source of a Knowledge page, read as the messages come: each message is asked
 * about once when it is first shown, and all of them again on `refresh` (a notice, one's own save, the timer).
 * A message that has only just been written is no page's source yet, so it waits for the next `refresh`, unless a
 * notice about it came first.
 */
import { knowledgeIdBatches, withoutKnowledgePage, type KnowledgeSource } from './knowledge-dot';

/** The sources of these messages, or null when the server could not say. */
type Read = (ids: string[]) => Promise<KnowledgeSource[] | null>;

/** How long after it arrived a message shown for the first time still counts as just written. */
const JUST_ARRIVED_MS = 10_000;
/** How long a notice about a message that is not shown yet is remembered. */
const NOTICE_KEPT_MS = 30_000;

/** Ids with the time each was noted, forgotten after `keptMs`. */
class RecentIds {
  private readonly at = new Map<string, number>();
  constructor(private readonly keptMs: number) {}
  note(id: string): void {
    for (const old of [...this.at.keys()]) if (!this.has(old)) this.at.delete(old);
    this.at.set(id, Date.now());
  }
  has(id: string): boolean {
    const at = this.at.get(id);
    return at !== undefined && Date.now() - at < this.keptMs;
  }
}

export class KnowledgeDotReads {
  /** The newest question about each shown message, 0 before the first. Only its answer counts. */
  private asked = new Map<string, number>();
  private found = new Map<string, KnowledgeSource[]>();
  private questions = 0;
  private closed = false;
  private readonly justArrived = new RecentIds(JUST_ARRIVED_MS);
  private readonly noticed = new RecentIds(NOTICE_KEPT_MS);
  /** Whether a question went unanswered since the last refresh. */
  missed = false;

  constructor(private readonly read: Read, private readonly onChange: (sources: KnowledgeSource[]) => void) {}

  /** This message came over the live connection, or this person just sent it. Call before it is shown. */
  arrived(id: string): void { this.justArrived.note(id); }

  /** A notice named this message as a page's source; the message itself may still be on its way. */
  notice(id: string): void { this.noticed.note(id); }

  /** The messages shown now. Reads only about those that were not shown before and did not just arrive. */
  show(ids: readonly string[]): void {
    const shown = new Set(ids);
    let gone = false;
    for (const id of [...this.asked.keys()]) {
      if (shown.has(id)) continue;
      this.asked.delete(id);
      gone = this.found.delete(id) || gone;
    }
    if (gone) this.tell();
    const first = [...shown].filter((id) => !this.asked.has(id));
    const waits = (id: string) => this.justArrived.has(id) && !this.noticed.has(id);
    for (const id of first) if (waits(id)) this.asked.set(id, 0);
    this.ask(first.filter((id) => !this.asked.has(id)));
  }

  /** Reads about every message shown. An answer still on its way is from before this, and is not used. */
  refresh(): void {
    this.missed = false;
    this.ask([...this.asked.keys()]);
  }

  /** A page is gone: its dots go at once, before any read. */
  dropPage(pageId: string): void {
    let changed = false;
    for (const [id, sources] of this.found) {
      const left = withoutKnowledgePage(sources, pageId);
      if (left.length === sources.length) continue;
      changed = true;
      if (left.length > 0) this.found.set(id, left); else this.found.delete(id);
    }
    if (changed) this.tell();
  }

  close(): void { this.closed = true; }

  private ask(ids: string[]): void {
    for (const batch of knowledgeIdBatches(ids)) {
      const question = ++this.questions;
      for (const id of batch) this.asked.set(id, question);
      void this.read(batch).catch(() => null).then((sources) => {
        if (this.closed) return;
        if (sources === null) { this.missed = true; return; }
        let changed = false;
        for (const id of batch) {
          if (this.asked.get(id) !== question) continue;
          const now = sources.filter((source) => source?.message_id === id);
          if (JSON.stringify(now) === JSON.stringify(this.found.get(id) ?? [])) continue;
          if (now.length > 0) this.found.set(id, now); else this.found.delete(id);
          changed = true;
        }
        if (changed) this.tell();
      });
    }
  }

  private tell(): void { this.onChange([...this.found.values()].flat()); }
}
