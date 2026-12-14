'use client';

// The document page's right panel (spec 5.3, mockup 2; plan Task F12): three
// tabs, Comments, History and Mentions. History is the version list and shows
// only to someone who can edit (spec 5.6) and isn't a guest (G2). Comments
// (comments-panel.tsx) and Mentions (mentions-panel.tsx) came with S6, as did
// History's "Show changes". On a desktop the panel is a column beside the
// document; at phone width (below 768 px) it is a bottom sheet.

import { useId, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { AppBottomSheet } from '@/components/overlay-primitives';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { DocumentHistoryPanel } from './document-history-panel';
import { CommentsPanel } from './comments-panel';
import { MentionsPanel } from './mentions-panel';
import type { DocRole } from './document-header';
import type { SessionScope } from './document-keys';
import type { LiveContent } from '@/lib/document-live-content';
import type { CommentDraft } from '@/lib/document-comments';

export type PanelTab = 'comments' | 'changes' | 'mentions';

const PHONE = '(max-width: 767px)';

/** True below 768 px. False when rendered on the server. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

// The `changes` tab reads "History" (DOCS-UI U13, design 3.6, ruling R2); its value stays `changes` for links and tests.
const TAB_LABEL: Record<PanelTab, string> = { comments: 'Comments', changes: 'History', mentions: 'Mentions' };

const panelTabs = (canSeeHistory: boolean): PanelTab[] => (canSeeHistory ? ['comments', 'changes', 'mentions'] : ['comments', 'mentions']);
/** The tab shown: the one asked for when the viewer may see it, else Comments. */
const shownTab = (tab: PanelTab, canSeeHistory: boolean): PanelTab => (panelTabs(canSeeHistory).includes(tab) ? tab : 'comments');

/** What the Comments tab needs from the page (S6). */
export type PanelComments = {
  role: DocRole; selfId: string | null; draft: CommentDraft | null; onDraftDone: () => void;
  activeId: string | null; onActivate: (commentId: string | null) => void;
};

function PanelBody({ tab, onTab, canSeeHistory, documentId, scope, names, onClose, liveContent, isSpreadsheet, comments }: {
  tab: PanelTab; onTab: (tab: PanelTab) => void; canSeeHistory: boolean; documentId: string; scope: SessionScope;
  names: ReadonlyMap<string, string>; onClose: () => void; liveContent?: LiveContent | null; isSpreadsheet?: boolean; comments: PanelComments;
}) {
  const tabs = panelTabs(canSeeHistory);
  const shown = shownTab(tab, canSeeHistory);
  const panelId = useId();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center justify-between gap-1 border-b border-[var(--ghost-border)] px-3 pb-2.5 pt-1 md:pt-3">
        <SegmentedTabs label="Document panel tabs" items={tabs.map((id) => ({ id, label: TAB_LABEL[id] }))} value={shown} onChange={onTab} panelId={panelId} className="min-w-0" />
        <button type="button" onClick={onClose} aria-label="Close panel" className="deft-icon-button flex-shrink-0">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={segmentedTabId(panelId, shown)} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {shown === 'changes' ? (
          <DocumentHistoryPanel documentId={documentId} scope={scope} names={names} liveContent={liveContent} isSpreadsheet={isSpreadsheet} />
        ) : shown === 'comments' ? (
          <CommentsPanel documentId={documentId} scope={scope} {...comments} />
        ) : (
          <MentionsPanel documentId={documentId} scope={scope} />
        )}
      </div>
    </div>
  );
}

export function DocumentRightPanel(props: {
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  onClose: () => void;
  /** Edit and up (spec 5.6), never a guest (G2): canSeeHistory in document-header.tsx. */
  canSeeHistory: boolean;
  documentId: string;
  scope: SessionScope;
  names: ReadonlyMap<string, string>;
  /** The live editor's content, for History's comparison (null while the page is read-only). */
  liveContent?: LiveContent | null;
  isSpreadsheet?: boolean;
  comments: PanelComments;
}) {
  const phone = useIsPhone();
  if (phone) {
    return (
      // Polish2 P6: the sheet is named by its tab ("History"), not the generic "Document panel". Polish3 P18: the
      // selected tab right under it already shows that word, so the title names the sheet without being drawn.
      <AppBottomSheet open onClose={props.onClose} title={TAB_LABEL[shownTab(props.tab, props.canSeeHistory)]} titleHidden>
        <div className="flex max-h-[56vh] min-h-[40vh] min-w-0 flex-col">
          <PanelBody {...props} />
        </div>
      </AppBottomSheet>
    );
  }
  return (
    <aside aria-label="Document panel" className="flex w-[340px] min-w-0 flex-shrink-0 flex-col border-l border-[var(--ghost-border)]">
      <PanelBody {...props} />
    </aside>
  );
}
