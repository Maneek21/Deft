/**
 * The one place a kind of Knowledge page gets its word, icon and colour, and the small marks that say how far to trust a
 * page and where it sits (170). The kinds use the six fixed tint pairs, so they never follow the highlight a person
 * picks, and a kind is always shown with its word.
 */
import { Brain, CircleCheck, Cog, Heart, Lightbulb, Link as LinkIcon, RotateCcw, Scale, Users, type LucideIcon } from 'lucide-react';
import { pausedRefusalMessage } from '@/lib/paused-notice';

export const WIKI_TYPES = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'] as const;
export type WikiType = (typeof WIKI_TYPES)[number];

type TypeVisual = { label: string; plural: string; icon: LucideIcon; fg: string; bg: string };

const tint = (n: 1 | 2 | 3 | 4 | 5 | 6) => ({ fg: `var(--person-tint-${n}-fg)`, bg: `var(--person-tint-${n}-bg)` });
const NEUTRAL = { fg: 'var(--on-surface-variant)', bg: 'var(--surface-container-high)' };

export const WIKI_TYPE_VISUALS: Record<WikiType, TypeVisual> = {
  concept: { label: 'Concept', plural: 'Concepts', icon: Brain, ...tint(3) },
  entity: { label: 'Entity', plural: 'Entities', icon: Users, ...tint(5) },
  decision: { label: 'Decision', plural: 'Decisions', icon: Scale, ...tint(1) },
  resource: { label: 'Resource', plural: 'Resources', icon: LinkIcon, ...NEUTRAL },
  // The rose pair reads as trouble on a way of working, so it goes with the heart.
  procedure: { label: 'Procedure', plural: 'Procedures', icon: Cog, ...tint(6) },
  preference: { label: 'Preference', plural: 'Preferences', icon: Heart, ...tint(4) },
  fact: { label: 'Fact', plural: 'Facts', icon: Lightbulb, ...tint(2) },
};

/** A kind the app does not know is shown as a fact. */
export function wikiTypeVisual(type: string): TypeVisual {
  return Object.hasOwn(WIKI_TYPE_VISUALS, type) ? WIKI_TYPE_VISUALS[type as WikiType] : WIKI_TYPE_VISUALS.fact;
}

/** The kind as a small tag: icon and word. */
export function WikiTypeTag({ type }: { type: string }) {
  const { label, icon: Icon, fg, bg } = wikiTypeVisual(type);
  return (
    <span className="deft-chip" style={{ background: bg, color: fg, borderColor: 'transparent' }}>
      <Icon size={12} aria-hidden="true" />
      {label}
    </span>
  );
}

/** The square beside a title in a list. Decoration: the row says the kind in words, so it is not read out. */
export function WikiTypeTile({ type, size = 32 }: { type: string; size?: number }) {
  const { icon: Icon, fg, bg } = wikiTypeVisual(type);
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center justify-center rounded-[var(--radius-md)]"
      style={{ width: size, height: size, background: bg, color: fg }}>
      <Icon size={Math.round(size * 0.45)} aria-hidden="true" />
    </span>
  );
}

/**
 * How sure the workspace is of a page, always in words. A page under 80% also gets a short bar, amber from 50% and red
 * below it: the same limits as the Stats view. A phone shows the words alone.
 */
export function ConfidenceMark({ value }: { value: number }) {
  const pair = value >= 0.5 ? 'review' : 'blocked';
  return (
    <span className="deft-num inline-flex items-center gap-1.5 whitespace-nowrap">
      {value < 0.8 && (
        <span data-confidence-bar aria-hidden="true" className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-[var(--surface-container-highest)] md:inline-block">
          <span className="block h-full rounded-full" style={{ width: `${value * 100}%`, background: `var(--status-${pair}-fg)` }} />
        </span>
      )}
      {Math.round(value * 100)}% confidence
    </span>
  );
}

/** Whether a decision still stands. */
export function DecisionState({ reversed }: { reversed: boolean }) {
  const pair = reversed ? 'blocked' : 'done';
  const Icon = reversed ? RotateCcw : CircleCheck;
  return (
    <span className="deft-chip" style={{ background: `var(--status-${pair}-bg)`, color: `var(--status-${pair}-fg)`, borderColor: 'transparent' }}>
      <Icon size={12} aria-hidden="true" />
      {reversed ? 'Reversed' : 'Active'}
    </span>
  );
}

export type MemoryRoutablePage = {
  scope: string;
  space_id: string | null;
  origin_space_id?: string | null;
  origin_message_id?: string | null;
  created_via?: string | null;
};

function memoryRouteLabel(page: MemoryRoutablePage): string {
  if (page.scope === 'user') return 'Personal memory';
  if (page.scope === 'space' || page.space_id) return 'Channel memory';
  if (page.origin_space_id) return 'Company memory from channel';
  if (page.origin_message_id) return 'Company memory from chat';
  return 'Company memory';
}

/** Where a page sits. Quiet words: it names a place, not a kind or a state. */
export function MemoryRouteBadge({ page }: { page: MemoryRoutablePage }) {
  return <span>{memoryRouteLabel(page)}</span>;
}

/** What to say when a save is refused: the paused reason, the server's own sentence for a text that is too long or missing, else the screen's. */
export async function refusalWords(res: Response, otherwise: string): Promise<string> {
  const said = await res.json().catch(() => null);
  const paused = pausedRefusalMessage(said, res.status);
  if (paused) return paused;
  return ['TEXT_TOO_LONG', 'TEXT_REQUIRED'].includes(said?.code) && typeof said.error === 'string' ? said.error : otherwise;
}

/** A page's link count under its title in the Pages list: "1 link", "2 links" (170 retest). */
export function linkCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'link' : 'links'}`;
}
