'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { hasTaskDescription, taskDescriptionBlocks, taskDescriptionHtml, taskDescriptionText } from '@deft/shared/rich-text';
import { useToast } from '@/components/toast';
import { api } from '@/lib/api';
import { isSignedInStill } from './session-writer';
import { copyFromMessage } from '@/lib/copy-text';
import { hasUnsavedDescription } from './task-detail-updates';
import { startTaskChange } from './task-saves';
import { onUnsavedAsked } from './unsaved-changes';
import { taskDescriptionPreview } from './editor/task-description';
import {
  combineDescriptions, DescriptionRefused, dropDescriptionDraft, keepDescriptionDraft, keptDescriptionDraft, onlyOrderDiffers, sameDescription, saveTaskDescription,
  settleDescriptionDraft,
  type DescriptionSaveResult, type SavedDescription,
} from './task-description-save';

const copyDescription = (html: string) => copyFromMessage(taskDescriptionText(html) || html);

const descriptionWaits = (key: string) => `Your description for ${key} is not saved yet. Open the task again to finish it.`;

type OpenDescription = Pick<Options, 'setSaveNotice' | 'onSaved' | 'onGone' | 'reload'> & {
  offerOtherDescription: (other: SavedDescription) => void;
};

// Only unfinished saves live beyond an opening. The key already includes the person,
// workspace and task. Reuse the queue only for the same signed-in session.
const pendingWrites = new Map<string, ReturnType<typeof descriptionState>>();

function descriptionState(session: string | null) {
  return {
    /** `choices`: how often a version was chosen. What waited to be saved before that is not sent any more. */
    session, key: '', title: '', revision: 0, choices: 0, dirty: false, view: null as OpenDescription | null, refusal: '', html: '',
    base: undefined as SavedDescription | undefined,
    other: null as SavedDescription | null,
    recovery: null as SavedDescription | null,
    preview: null as string | null,
    useMine: false,
    debounce: undefined as ReturnType<typeof setTimeout> | undefined,
    pending: null as (() => Promise<void>) | null,
    queue: Promise.resolve(), saving: 0, readAgain: false,
  };
}

function cancelDescriptionSave(writing: ReturnType<typeof descriptionState>) {
  clearTimeout(writing.debounce);
  writing.pending = null;
}

// Date.parse handles offsets, but discards the precision after milliseconds.
function compareVersions(a: string, b: string) {
  const milliseconds = Date.parse(a) - Date.parse(b);
  if (milliseconds !== 0) return milliseconds;
  const remainder = (value: string) => (/\.(\d+)/.exec(value)?.[1] ?? '').slice(3).padEnd(6, '0');
  return Number(remainder(a)) - Number(remainder(b));
}

function sameWriter(writing: ReturnType<typeof descriptionState>) {
  return isSignedInStill(writing.session);
}

type Options = {
  taskId: string;
  descriptionDraftKey: string | null;
  sessionCacheScope: string | null;
  setSaveNotice: (notice: string) => void;
  onGone: (response: Pick<Response, 'status'>) => void;
  onSaved: (result: SavedDescription) => void;
  reload: () => void;
};

export function useTaskDescription(options: Options) {
  const { taskId, descriptionDraftKey, sessionCacheScope, setSaveNotice } = options;
  const callbacks = useRef(options);
  callbacks.current = options;
  const toast = useToast();
  const [descValue, setDescValue] = useState('');
  const writing = useMemo(() => {
    const pending = descriptionDraftKey && pendingWrites.get(descriptionDraftKey);
    return pending && sameWriter(pending) ? pending : descriptionState(api.getAccessToken());
  }, [taskId, descriptionDraftKey, sessionCacheScope]);
  // Only check incoming content. Edits already came through this editor's schema.
  const showDescription = (html: string, preview = taskDescriptionPreview(html)) => {
    writing.preview = preview;
    setDescValue(html);
  };
  const [otherDescription, setOtherDescription] = useState<SavedDescription | null>(null);
  const offerOtherDescription = (other: SavedDescription | null) => { writing.other = other; setOtherDescription(other); };

  useEffect(() => {
    const view: OpenDescription = {
      setSaveNotice, offerOtherDescription,
      onSaved: task => callbacks.current.onSaved(task),
      onGone: response => callbacks.current.onGone(response),
      reload: () => callbacks.current.reload(),
    };
    writing.view = view;
    setSaveNotice(writing.refusal || (writing.saving && writing.dirty && !writing.other ? 'Saving description…' : ''));
    setOtherDescription(writing.other);
    showDescription(writing.html);
    return () => {
      if (writing.view !== view) return;
      writing.view = null;
      const save = writing.pending;
      cancelDescriptionSave(writing);
      if (writing.refusal || writing.recovery || !sameWriter(writing)) return;
      if (save) void save().catch(() => {});
      else if (writing.dirty && !writing.saving) toast({ message: descriptionWaits(writing.key) });
    };
  }, [writing]);

  const saveDescription = (html: string) => {
    const { revision, choices } = writing;
    const canSend = () => !writing.refusal && !writing.other && writing.choices === choices && sameWriter(writing);
    if (descriptionDraftKey) pendingWrites.set(descriptionDraftKey, writing);
    writing.saving++;
    // In its turn among the changes of this task. It names no thing, so a later one does not take its place.
    const own = startTaskChange(taskId, []);
    const operation = writing.queue.then(() => own.send(async () => {
      if (!canSend()) return;
      writing.view?.setSaveNotice('Saving description…');
      const base = writing.base;
      let saved: DescriptionSaveResult | null = null;
      if (!base || !sameDescription(base.description, html)) {
        saved = await saveTaskDescription((body) => {
          if (!canSend()) throw new Error('Description save stopped');
          return api.patch(`/api/tasks/${taskId}`, body);
        }, base, html);
      }
      // With the panel closed nobody else tells the list.
      if (saved?.kind === 'saved') own.saved(writing.view ? undefined : { row: saved.task });
      if (!canSend()) return;
      if (saved?.kind === 'changed') {
        cancelDescriptionSave(writing);
        if (!writing.view) {
          writing.other = saved.other;
          return toast({ message: descriptionWaits(writing.key) });
        }
        writing.view.setSaveNotice('');
        return writing.view.offerOtherDescription(saved.other);
      }
      settleDescriptionDraft(descriptionDraftKey, html, saved?.task ?? base);
      if (saved) writing.base = saved.task;
      if (writing.revision === revision) {
        writing.dirty = false;
        writing.view?.setSaveNotice('Description saved');
      }
      if (saved) writing.view?.onSaved(saved.task);
    })).catch(error => {
      if (!sameWriter(writing) || writing.refusal) return;
      if (error instanceof DescriptionRefused) {
        writing.refusal = error.message;
        cancelDescriptionSave(writing);
        const kept = keptDescriptionDraft(descriptionDraftKey);
        if (kept) keepDescriptionDraft(descriptionDraftKey, kept.html, kept.base, error.message, kept.useMine);
        if (writing.view) {
          writing.view.setSaveNotice(error.message);
          writing.view.onGone(error);
        } else {
          const copy = writing.html;
          toast({
            message: `The description for ${writing.key} (${writing.title}) was not saved. ${error.message}`,
            tone: 'error',
            action: hasTaskDescription(copy) ? { label: 'Copy description', run: async () => {
              if (!sameWriter(writing)) throw new Error('Sign in again to copy your description.');
              return copyDescription(copy);
            } } : undefined,
          });
        }
        return;
      }
      if (writing.choices !== choices) return;
      const pausedMessage = (error as { code?: unknown; message?: unknown } | null)?.code === 'PAUSED'
        && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message : null;
      if (!writing.view) toast({ message: pausedMessage ? `The description for ${writing.key} (${writing.title}) was not saved. ${pausedMessage}` : descriptionWaits(writing.key), tone: 'error' });
      else if (writing.revision === revision) writing.view.setSaveNotice(pausedMessage ?? 'Description not saved. Try again before leaving.');
      throw error;
    }).finally(() => {
      own.failed();
      writing.saving--;
      if (!writing.saving && descriptionDraftKey && pendingWrites.get(descriptionDraftKey) === writing) {
        pendingWrites.delete(descriptionDraftKey);
      }
      if (writing.saving || !writing.readAgain || writing.refusal) return;
      writing.readAgain = false;
      if (sameWriter(writing)) writing.view?.reload();
    });
    writing.queue = operation.catch(() => {});
    return operation;
  };

  const scheduleSave = (html: string) => {
    setSaveNotice('Description not yet saved');
    cancelDescriptionSave(writing);
    const save = () => saveDescription(html);
    writing.pending = save;
    writing.debounce = setTimeout(() => {
      if (writing.pending !== save) return;
      writing.pending = null;
      void save().catch(() => {});
    }, 800);
  };

  const recoverDescription = (saved: SavedDescription) => {
    writing.recovery = saved;
    if (saved.project_deleted) {
      writing.refusal ||= 'This project has been deleted.';
      setSaveNotice(writing.refusal);
      return;
    }
    writing.refusal = '';
    if (!sameDescription(writing.base?.description, saved.description)) {
      setSaveNotice('');
      offerOtherDescription(saved);
      return;
    }
    writing.base = saved;
    setSaveNotice('Your draft has not been saved.');
  };

  const receiveDescription = useRef<(saved: SavedDescription, revision: number) => void>(() => {});
  receiveDescription.current = (saved, revision) => {
    const known = writing.base;
    // A conflict response can be newer than the draft's base. Only a newer
    // read may replace the version the person is deciding whether to keep.
    if (writing.other && compareVersions(saved.updated_at, writing.other.updated_at) <= 0) return;
    if (known && compareVersions(saved.updated_at, known.updated_at) < 0) {
      if (!writing.dirty) showDescription(taskDescriptionHtml(known.description));
      return;
    }
    if (writing.saving) { writing.readAgain = true; return; }
    if (!writing.dirty) {
      if (writing.revision !== revision) return;
      writing.base = saved;
      const draft = keptDescriptionDraft(descriptionDraftKey);
      if (!draft || sameDescription(draft.html, saved.description)) {
        if (draft) dropDescriptionDraft(descriptionDraftKey);
        if (saved.project_deleted || writing.refusal) {
          writing.refusal = saved.project_deleted ? 'This project has been deleted.' : '';
          setSaveNotice(writing.refusal);
        }
        showDescription(taskDescriptionHtml(saved.description));
        return;
      }
      writing.dirty = true;
      ++writing.revision;
      writing.html = draft.html;
      writing.base = draft.base;
      const sameBase = sameDescription(draft.base.description, saved.description);
      writing.useMine = sameBase && draft.useMine === true;
      // An older editor may already have flattened its draft. Keep it for copying, but
      // never replay that draft over the picture, table or checklist on the server.
      const savedPreview = sameBase ? taskDescriptionPreview(taskDescriptionHtml(saved.description)) : null;
      if (savedPreview !== null || writing.useMine) {
        showDescription(draft.html, savedPreview ?? taskDescriptionHtml(saved.description));
        return recoverDescription(saved);
      }
      showDescription(draft.html);
      if (draft.refusal || saved.project_deleted) {
        writing.refusal = draft.refusal ?? '';
        return recoverDescription(saved);
      }
      if (sameBase) {
        writing.base = saved;
        // A restored draft follows the same delay as typing. The panel can finish opening
        // and a new edit, a live change or a refusal can still cancel the pending write.
        return scheduleSave(draft.html);
      }
      return offerOtherDescription(saved);
    }
    if (sameDescription(writing.html, saved.description)) {
      cancelDescriptionSave(writing);
      if (writing.recovery) showDescription(taskDescriptionHtml(saved.description));
      writing.base = saved;
      writing.dirty = false;
      writing.refusal = '';
      writing.recovery = null;
      dropDescriptionDraft(descriptionDraftKey);
      offerOtherDescription(null);
      return setSaveNotice('Description saved');
    }
    if (writing.refusal || writing.recovery) return recoverDescription(saved);
    if (!writing.other && sameDescription(known?.description, saved.description)) {
      writing.base = saved;
      return;
    }
    cancelDescriptionSave(writing);
    setSaveNotice('');
    offerOtherDescription(saved);
  };
  const chooseDescription = (choice: 'mine' | 'other' | 'both') => {
    const other = writing.other;
    if (!other || writing.refusal) return;
    const base = writing.base?.description ?? '';
    writing.base = other;
    writing.useMine = choice === 'mine'
      && (writing.preview !== null || taskDescriptionPreview(taskDescriptionHtml(other.description)) !== null);
    writing.recovery = null;
    offerOtherDescription(null);
    ++writing.revision;
    ++writing.choices;
    if (choice === 'other') {
      writing.dirty = false;
      dropDescriptionDraft(descriptionDraftKey);
      showDescription(writing.html = taskDescriptionHtml(other.description));
      return;
    }
    const text = choice === 'both' ? combineDescriptions(base, descValue, other.description ?? '') : descValue;
    writing.dirty = true;
    writing.html = text;
    keepDescriptionDraft(descriptionDraftKey, text, other, undefined, writing.useMine);
    showDescription(text);
    // Also while it waits behind another change of this task.
    setSaveNotice('Saving description…');
    void saveDescription(text).catch(() => {});
  };
  /** Nothing to join: both have the same content, and only one order can stay. */
  const onlyOrder = useMemo(() => otherDescription !== null && onlyOrderDiffers(descValue, otherDescription.description ?? ''), [otherDescription, descValue]);
  const discardDescription = () => {
    const latest = writing.recovery ?? writing.base;
    if (!latest) return;
    cancelDescriptionSave(writing);
    ++writing.revision;
    ++writing.choices;
    writing.base = latest;
    writing.dirty = false;
    writing.recovery = null;
    dropDescriptionDraft(descriptionDraftKey);
    showDescription(writing.html = taskDescriptionHtml(latest.description));
    setSaveNotice(writing.refusal);
  };

  // Keep both includes every server block, in order, even after the draft is
  // reopened. A flattened draft from an older editor cannot pass this check.
  const canRetryProtectedDescription = () => {
    if (!writing.dirty) return false;
    // Only an explicit Use mine for this version can replace the saved blocks.
    if (writing.useMine) return true;
    if (!writing.base?.description) return false;
    const saved = taskDescriptionBlocks(writing.base.description);
    let next = 0;
    for (const block of taskDescriptionBlocks(writing.html)) {
      if (block === saved[next]) next++;
    }
    return saved.length > 0 && next === saved.length;
  };
  const flushDescription = async (explicit = false) => {
    if (!writing.dirty || writing.other || writing.refusal || (writing.saving && !writing.pending)) return;
    if (writing.preview != null && (!explicit || !canRetryProtectedDescription())) return;
    if (writing.recovery) {
      if (!explicit) return;
      writing.recovery = null;
      if (writing.preview !== null) showDescription(writing.html);
      keepDescriptionDraft(descriptionDraftKey, writing.html, writing.base, undefined, writing.useMine);
    }
    const save = writing.pending;
    cancelDescriptionSave(writing);
    try { await (save ? save() : saveDescription(writing.html)); } catch { /* The save notice offers a retry. */ }
  };
  useEffect(() => {
    const unsaved = () => hasUnsavedDescription(writing.pending ? '' : undefined, writing.dirty);
    const stopSaying = onUnsavedAsked(() => (unsaved() ? [{ kind: 'task', id: taskId }] : []));
    const warn = (event: BeforeUnloadEvent) => {
      if (unsaved()) {
        event.preventDefault(); event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => { stopSaying(); window.removeEventListener('beforeunload', warn); };
  }, [writing]);

  const editDescription = (html: string) => {
    if (writing.preview || writing.refusal) return;
    writing.useMine = false;
    writing.recovery = null;
    writing.dirty = true;
    ++writing.revision;
    writing.html = html;
    setDescValue(html);
    keepDescriptionDraft(descriptionDraftKey, html, writing.base, writing.refusal || undefined);
    if (writing.other || writing.refusal) return;
    scheduleSave(html);
  };

  const keepForCopy = () => {
    cancelDescriptionSave(writing);
    const draft = keptDescriptionDraft(descriptionDraftKey);
    offerOtherDescription(null);
    writing.refusal = 'This task is no longer available.';
    if (writing.dirty) {
      keepDescriptionDraft(descriptionDraftKey, writing.html, writing.base, writing.refusal, writing.useMine);
    } else if (draft) {
      keepDescriptionDraft(descriptionDraftKey, draft.html, draft.base, writing.refusal, draft.useMine);
      writing.html = draft.html;
      writing.dirty = true;
      writing.base = draft.base;
      showDescription(draft.html);
    }
  };
  const unsavedDescription = () => writing.dirty && hasTaskDescription(writing.html) ? writing.html : '';
  return { writing, descValue, editDescription, flushDescription, discardDescription, otherDescription, onlyOrder, chooseDescription,
    receiveDescription, unsavedDescription, keepForCopy, canRetryProtectedDescription };
}
