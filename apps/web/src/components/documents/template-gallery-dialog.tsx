'use client';

// The "New document" gallery (DOCS-UI U12b, design 3.11): start blank, from a
// built-in template (a preview drawn from its own headings, and a one-line
// description), or from a workspace or personal template (M1's
// GET /api/document-templates). Each card is a button; picking one creates the
// document through the caller (NewDocumentMenu), which says which card is
// creating and any refusal. The previews come from the browser-safe
// `@deft/doc-schema/templates-data` subpath only (through lib/template-previews),
// never the package root.

import type { JSX, ReactNode } from 'react';
import useSWR from 'swr';
import { Loader2, X } from 'lucide-react';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { TEMPLATE_DESCRIPTION, templateHasActionItems, templateHasContents, templateHeadings } from '@/lib/template-previews';
import { documentTemplatesKey, fetchScopedJson, type SessionScope } from './document-keys';

export type TemplateList = {
  builtin: Array<{ key: string; title: string }>;
  workspace: Array<{ id: string; title: string; drive_name: string | null }>;
  personal: Array<{ id: string; title: string }>;
};

export type TemplateChoice = { builtin: string } | { document_id: string } | null;

/** One key per choice, so the card being created can be told apart: "blank", "builtin:{key}" or "document:{id}". */
export function templateChoiceKey(choice: TemplateChoice): string {
  if (choice === null) return 'blank';
  return 'builtin' in choice ? `builtin:${choice.builtin}` : `document:${choice.document_id}`;
}

const GRID = 'grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(200px,1fr))]';
const LOAD_ERROR = "Couldn't load templates. You can still start blank.";
const WORKSPACE_EMPTY = 'No workspace templates yet. Open a document in an open drive and choose ⋯ › Save as template.';
const PERSONAL_EMPTY = 'Save one of your own documents as a template to reuse it here.';

/** A bar's width in the preview: the first (the heading) wide, the rest from their text so they differ. */
const barWidth = (text: string, index: number) => (index === 0 ? 55 : Math.min(85, 28 + text.length * 3));

function Bar({ width, strong = false, tint }: { width: number; strong?: boolean; tint?: string }) {
  return (
    <span
      className={`block shrink-0 rounded-[3px] ${strong ? 'h-[7px]' : 'h-[5px]'}`}
      style={{
        width: `${width}%`,
        background: tint ?? (strong ? 'var(--outline)' : 'var(--surface-container-highest)'),
        opacity: tint ? 0.4 : strong ? 0.55 : undefined,
      }}
    />
  );
}

/**
 * The card's preview: a bar per heading (the first darker), a checkbox row for a task list, and a short
 * primary bar first for a table of contents. 72×52 at phone width, the card's width × 84 px above it.
 */
function Thumbnail({ headings, actionItems = false, contents = false, compact = false }: {
  headings: string[]; actionItems?: boolean; contents?: boolean;
  /** 72×52 at every width (polish2 P8: the Start blank row). */
  compact?: boolean;
}) {
  // "Action items" is the task list: it draws as the checkbox row, not as a bar.
  const bars = actionItems ? headings.filter((heading) => heading.trim().toLowerCase() !== 'action items') : headings;
  return (
    <span
      aria-hidden="true"
      className={`flex h-[52px] w-[72px] shrink-0 flex-col gap-[3px] overflow-hidden rounded-lg border p-1.5 ${compact ? '' : 'sm:h-[84px] sm:w-full sm:gap-[5px] sm:px-2.5 sm:py-2'}`}
      style={{ background: 'var(--surface)', borderColor: 'var(--outline-variant)' }}
    >
      {contents && <Bar width={30} tint="var(--primary)" />}
      {bars.map((heading, index) => <Bar key={`${index}-${heading}`} width={barWidth(heading, index)} strong={index === 0} />)}
      {actionItems && (
        <span className="flex shrink-0 items-center gap-1">
          <span className="block h-[7px] w-[7px] shrink-0 rounded-[2px] border" style={{ borderColor: 'var(--outline)' }} />
          <Bar width={50} />
        </span>
      )}
    </span>
  );
}

/** The preview for a blank page, or for a template whose headings aren't known here (workspace, personal). */
const GENERIC_HEADINGS = ['Title', 'Some text', 'Text'];

function Card({ title, description, thumbnail, creating, disabled, onPick, wide = false }: {
  title: string; description: string | null; thumbnail: ReactNode; creating: boolean; disabled: boolean; onPick: () => void;
  /** One full-width row at every width (polish2 P8: Start blank, its own treatment rather than a lone grid card). */
  wide?: boolean;
}) {
  const name = title.trim() || 'Untitled';
  return (
    <button
      type="button"
      aria-label={description ? `${name}. ${description}` : name}
      aria-busy={creating || undefined}
      aria-disabled={creating || undefined}
      disabled={disabled}
      onClick={() => { if (!creating) onPick(); }}
      className={`flex h-16 w-full min-w-0 items-center gap-3 rounded-xl border p-1.5 pr-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${wide ? '' : 'sm:h-auto sm:flex-col sm:items-stretch sm:gap-0 sm:p-2.5'}`}
      style={{ borderColor: 'var(--outline-variant)', background: 'var(--surface-container-low)', color: 'var(--on-surface)' }}
    >
      {thumbnail}
      <span className={`block min-w-0 flex-1 ${wide ? '' : 'sm:mt-2'}`}>
        <span className={`block truncate text-[13px] font-semibold ${wide ? '' : 'sm:whitespace-normal'}`}>{name}</span>
        {creating ? (
          <span className="mt-px flex items-center gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />Creating…
          </span>
        ) : description && (
          <span className={`mt-px block truncate text-[12px] leading-snug ${wide ? '' : 'sm:whitespace-normal'}`} style={{ color: 'var(--on-surface-variant)' }}>{description}</span>
        )}
      </span>
    </button>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <h3 className="eyebrow mb-2">{label}</h3>
      {children}
    </div>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-[10px] border border-dashed p-3 text-[12.5px]" style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface-variant)' }}>
      {children}
    </p>
  );
}

/**
 * The gallery's body: Start blank, then Built-in, Workspace templates and Your templates. Six skeleton cards
 * while the list loads; a load error keeps the blank card usable. `creating` is the picked card's
 * `templateChoiceKey`: that card spins, the others are disabled. A refusal shows at the top.
 */
export function TemplateGallery({ templates, error = false, creating = null, refusal = null, onPick }: {
  templates: TemplateList | undefined;
  error?: boolean;
  creating?: string | null;
  refusal?: string | null;
  onPick: (choice: TemplateChoice) => void;
}): JSX.Element {
  const card = (choice: TemplateChoice, title: string, description: string | null, thumbnail: ReactNode, wide = false) => {
    const key = templateChoiceKey(choice);
    return (
      <Card key={key} title={title} description={description} thumbnail={thumbnail} wide={wide}
        creating={creating === key} disabled={creating !== null && creating !== key} onPick={() => onPick(choice)} />
    );
  };
  const generic = <Thumbnail headings={GENERIC_HEADINGS} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {refusal && <Callout tone="error" urgent>{refusal}</Callout>}
      <Section label="Start blank">
        {card(null, 'Blank document', 'An empty page.', <Thumbnail headings={['Title']} compact />, true)}
      </Section>
      {error ? (
        <Callout tone="warn">{LOAD_ERROR}</Callout>
      ) : !templates ? (
        <div className={GRID} role="status" aria-label="Loading templates…">
          {Array.from({ length: 6 }, (_, index) => <div key={index} className="skeleton h-16 rounded-xl sm:h-[138px]" />)}
        </div>
      ) : (
        <>
          {templates.builtin.length > 0 && (
            <Section label="Built-in">
              <div className={GRID}>
                {templates.builtin.map((t) => card({ builtin: t.key }, t.title, TEMPLATE_DESCRIPTION[t.key] ?? null, (
                  templateHeadings(t.key).length > 0
                    ? <Thumbnail headings={templateHeadings(t.key)} actionItems={templateHasActionItems(t.key)} contents={templateHasContents(t.key)} />
                    : generic
                )))}
              </div>
            </Section>
          )}
          <Section label="Workspace templates">
            {templates.workspace.length === 0 ? <Hint>{WORKSPACE_EMPTY}</Hint> : (
              <div className={GRID}>
                {templates.workspace.map((t) => card({ document_id: t.id }, t.title, t.drive_name ? `From ${t.drive_name}` : 'From an open drive', generic))}
              </div>
            )}
          </Section>
          <Section label="Your templates">
            {templates.personal.length === 0 ? <Hint>{PERSONAL_EMPTY}</Hint> : (
              <div className={GRID}>
                {templates.personal.map((t) => card({ document_id: t.id }, t.title, null, generic))}
              </div>
            )}
          </Section>
        </>
      )}
    </div>
  );
}

/**
 * The gallery in an `AppDialog` titled "New document" (760 wide and centred, polish2 P8; full screen on a phone). It reads the
 * templates only while open. Closing is held while a card is creating, so a refusal isn't lost.
 */
export function TemplateGalleryDialog({ open, onClose, scope, creating, refusal, onPick }: {
  open: boolean;
  onClose: () => void;
  scope: SessionScope;
  creating: string | null;
  refusal: string | null;
  onPick: (choice: TemplateChoice) => void;
}): JSX.Element {
  const templates = useSWR<TemplateList>(open ? documentTemplatesKey(scope) : null, fetchScopedJson, { revalidateOnFocus: false });
  const close = () => { if (creating === null) onClose(); };
  return (
    <AppDialog
      open={open}
      onClose={close}
      title="New document"
      width={760}
      presentation="editor"
      placement="center"
      headerActions={(
        <button type="button" aria-label="Close" onClick={close}
          className="deft-control deft-control-sm inline-flex items-center justify-center rounded-lg" style={{ color: 'var(--on-surface-variant)' }}>
          <X size={16} aria-hidden="true" />
        </button>
      )}
    >
      <TemplateGallery templates={templates.data} error={templates.error !== undefined} creating={creating} refusal={refusal} onPick={onPick} />
    </AppDialog>
  );
}
