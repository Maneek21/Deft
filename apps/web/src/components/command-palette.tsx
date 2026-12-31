'use client';

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { api } from '@/lib/api';
import { moduleSearchNotice } from '@/lib/module-search-notice';
import {
  Search, Hash, CheckSquare, User, MessageCircle, MessageSquare,
  Sun, Plus, Settings, Bot, Tag, CalendarDays,
  BookOpen, FileText, Scale, BellOff, Smile, Clock, Boxes, Printer, Palette, X,
} from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { attentionPreview } from '@/lib/attention-preview';
import { isDirectChat } from '@/lib/chat-place';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { useTheme } from './theme-provider';
import { useToast } from './toast';
import {
  openTaskQuickCreate,
  openCreateSpace,
  createDocumentAndOpen,
  toggleDnd,
  setStatusFromArgs,
  openDeftyDm,
} from '@/lib/quick-actions';
import { leaveScreen, useGo } from '@/lib/use-leave-question';
import { isWindowOpen } from '@/lib/window-open';
import { handleFocusTrap, openerChain, restoreFocus } from '@/components/overlay-primitives';
import { createReminderFromArgs } from '@/lib/reminder-command';
import { paletteDocuments, type PaletteDocument } from '@/lib/palette-documents';
import { paletteFiles, type PaletteFile } from '@/lib/palette-files';
import { isQuickFindShortcut, SEARCH_OPENED_EVENT } from '@/lib/global-shortcuts';
import { DO_NOT_DISTURB, NO_STATUS, useOwnStatus } from '@/hooks/use-own-status';
import { printCurrentDocument } from '@/lib/document-export';
import {
  FILTER_LABEL, filterParams, nextSearchStep, removeToken, withFilter,
  type FilterKey, type FilterSuggestion, type SearchFilter, type SearchStep,
} from '@/lib/search-filters';
import { getUserTimezone } from '@/lib/time';
import { useFilterChoices } from '@/hooks/use-filter-choices';
import { FILTER_CHOICES_ID, FilterBar, FilterChoiceList, filterChoiceId } from './search-filters';
import { DriveFileIcon } from './drive/drive-file-icon';

const OPEN_COMMAND_PALETTE_EVENT = 'deft:open-command-palette';

type WikiResult = { id: string; title: string; summary: string | null; slug: string | null; type: string | null; source_id: string };
type DecisionResult = { id: string; title: string; summary: string | null; slug: string | null; source_id: string };
type ModuleSearchResult = {
  id: string;
  type: 'module_record';
  title: string;
  snippet: string | null;
  url: string;
  module_slug: string;
  module_name: string;
  collection_key: string;
  collection_name: string;
  updated_at: string;
  score: number;
};

type SearchResults = {
  /** `label` and `space_label`: the other people in a direct message, as the server names them for the reader. */
  spaces: { id: string; name: string; type: string; label?: string | null }[];
  tasks: { id: string; title: string; project_prefix: string; number: number; status: string }[];
  people: { id: string; name: string; email: string }[];
  messages: { id: string; content: string; space_id: string; space_name: string; space_type?: string; space_label?: string | null; user_name: string }[];
  tags: { id: string; name: string; color: string | null }[];
  modules: ModuleSearchResult[];
  wiki: WikiResult[];
  documents: PaletteDocument[];
  decisions: DecisionResult[];
  files: PaletteFile[];
};

const NO_RESULTS: SearchResults = {
  spaces: [], tasks: [], people: [], messages: [], tags: [], modules: [], wiki: [], documents: [], decisions: [], files: [],
};

type Command = {
  label: string;
  icon: any;
  /** Immediate-fire action. Mutually exclusive with `prompt`. */
  action?: () => void | Promise<void>;
  /**
   * Argument-prompt mode. When picked, the palette switches the input into
   * an "args" field and calls `submit(args)` on Enter — same UX as the
   * chat slash menu's prefill commands.
   */
  prompt?: {
    placeholder: string;
    submit: (args: string) => void | Promise<void>;
  };
};

function formatStatus(status: string): string {
  return statusLabel(status);
}

function isSafeInternalPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//');
}

const SEARCHING: SearchStep = { kind: 'search' };

export function CommandPalette() {
  const router = useRouter();
  const go = useGo();
  const pathname = usePathname();
  const { user, org } = useAuth();
  const { saveStatus } = useOwnStatus();
  const { openDmWith: openChatWith, presence } = useChatContext();
  const openDmWith = useCallback((id: string) => {
    let opened = Promise.resolve(true);
    leaveScreen(() => { opened = openChatWith(id); });
    return opened;
  }, [openChatWith]);
  // Defty by id: a guest's member list carries no one else's email (Q15).
  const deftyUserId = org?.defty_user_id ?? null;
  const { toggleTheme } = useTheme();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // Where the caret is in the field: the filter it stands in is the one being typed.
  const [caret, setCaret] = useState(0);
  const caretAfterRef = useRef<number | null>(null);
  // Message filters (lib/search-filters.ts). With one set, only messages are searched.
  const [filters, setFilters] = useState<SearchFilter[]>([]);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResults>(NO_RESULTS);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // When set, the palette is in "args prompt" sub-mode for the picked command.
  const [activePrompt, setActivePrompt] = useState<{ label: string; placeholder: string; submit: (args: string) => Promise<void> | void } | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const promptSubmission = useRef(0);
  const openRef = useRef(false);
  // In the same step as the window: a key pressed at once finds it open.
  useLayoutEffect(() => { openRef.current = open; }, [open]);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const searchRequestRef = useRef(0);
  // Message search pages (S1): the cursor for the next page of messages (null when every match is listed),
  // whether that page is loading, and why the last load failed. A page that comes back for an older query is dropped.
  const [messagesCursor, setMessagesCursor] = useState<string | null>(null);
  const [loadingMoreMessages, setLoadingMoreMessages] = useState(false);
  const [moreMessagesError, setMoreMessagesError] = useState<string | null>(null);
  // After "Show more" the selection moves to the first new message instead of back to the top.
  const selectAfterLoadRef = useRef<number | null>(null);

  const returning = useRef(false);
  const close = useCallback(() => {
    searchRequestRef.current += 1;
    returning.current = false;
    setOpen(false);
    setQuery('');
    setFilters([]);
    setResults(NO_RESULTS);
    setMessagesCursor(null);
    setLoadingMoreMessages(false);
    setMoreMessagesError(null);
    selectAfterLoadRef.current = null;
    setSelectedIndex(0);
    setActivePrompt(null);
    setPromptError(null);
    promptSubmission.current += 1;
  }, []);
  // What had the keyboard when it opened.
  const openersRef = useRef<HTMLElement[]>([]);
  const show = useCallback(() => {
    if (!openRef.current) openersRef.current = openerChain(document.activeElement);
    setOpen(true);
  }, []);
  /** Closes without going anywhere: the keyboard is back where it was, in a message with its cursor in its place, and the page stays where it is. */
  const closeAndReturn = useCallback(() => {
    close();
    returning.current = openRef.current;
  }, [close]);
  // In the step in which the window goes: any earlier its field still has the keyboard, and keeps it.
  useLayoutEffect(() => {
    if (open || !returning.current) return;
    returning.current = false;
    restoreFocus(openersRef.current, null, { preventScroll: true });
  }, [open]);

  const mode = activePrompt ? 'prompt' : query.startsWith('/') ? 'commands' : 'search';

  const step = useMemo(() => (open && mode === 'search' ? nextSearchStep(query, caret) : SEARCHING), [open, mode, query, caret]);

  /** Puts `text` in the field with the caret at `at`, and the keyboard back in it. */
  const writeQuery = useCallback((text: string, at: number) => {
    setQuery(text);
    setCaret(at);
    const field = inputRef.current;
    field?.focus();
    if (field?.value === text) field.setSelectionRange(at, at); else caretAfterRef.current = at;
  }, []);
  // The caret goes where writeQuery asked, once the field holds its text.
  useLayoutEffect(() => {
    const at = caretAfterRef.current;
    caretAfterRef.current = null;
    if (at !== null) inputRef.current?.setSelectionRange(at, at);
  }, [query, caret]);

  const setFilter = useCallback((filter: SearchFilter) => {
    if (step.kind === 'search') return;
    setFilters((current) => withFilter(current, filter));
    const rest = removeToken(query, step.token);
    writeQuery(rest.text, rest.caret);
  }, [step, query, writeQuery]);
  const chooseFilter = useCallback((item: FilterSuggestion) => {
    if (step.kind === 'search') return;
    setFilter({ key: step.token.key, value: item.id, label: item.kind === 'day' ? item.id : item.name });
  }, [step, setFilter]);
  const startFilter = useCallback((key: FilterKey) => {
    // A filter still being typed gives way to this one.
    const words = (step.kind === 'search' ? query : removeToken(query, step.token).text).trimEnd();
    const text = `${words ? `${words} ` : ''}${key}:`;
    writeQuery(text, text.length);
  }, [step, query, writeQuery]);
  const removeFilter = useCallback((key: FilterKey) => {
    setFilters((current) => current.filter((filter) => filter.key !== key));
    inputRef.current?.focus();
  }, []);

  const me = useMemo(() => (user ? { id: user.id, name: user.name } : null), [user?.id, user?.name]);
  const choices = useFilterChoices(step, query, me, setFilter);
  // What the search routes are asked: the words, then the filters. Null while a filter is being typed or chosen.
  const words = query.trim();
  const searchParams = mode === 'search' && step.kind === 'search' && (words || filters.length > 0)
    ? `q=${encodeURIComponent(words)}${filterParams(filters, getUserTimezone())}` : null;

  const COMMANDS: Command[] = useMemo(() => [
    {
      label: 'Create task',
      icon: Plus,
      action: () => { leaveScreen(() => openTaskQuickCreate(router, pathname || '')); close(); },
    },
    {
      label: 'New document',
      icon: FileText,
      action: () => {
        let asked = false;
        // As for Do Not Disturb below: a late answer leaves what is asked for by now alone.
        const submission = promptSubmission.current;
        asked = leaveScreen(async () => {
          const outcome = await createDocumentAndOpen(api, router);
          // A failure keeps the palette open with the reason, rather than closing on nothing.
          if (outcome.ok) close();
          else if (asked || submission !== promptSubmission.current) toast({ message: outcome.message, tone: 'error' });
          else setPromptError(outcome.message);
        });
        if (asked) close();
      },
    },
    {
      label: 'New space',
      icon: Hash,
      action: () => { openCreateSpace(); close(); },
    },
    {
      label: 'Set reminder',
      icon: Clock,
      prompt: {
        placeholder: 'e.g. 30m check email, tomorrow 9am check email',
        submit: async (args) => {
          // Here the words are typed without the command in front.
          toast({ message: await createReminderFromArgs(api, args, '') });
        },
      },
    },
    {
      label: 'Go to Reminders',
      icon: Clock,
      action: () => { go('/reminders'); close(); },
    },
    {
      label: 'Set status',
      icon: Smile,
      prompt: {
        placeholder: 'e.g. 🍕 Lunch',
        submit: async (args) => {
          await saveStatus(async () => {
            const saved = await setStatusFromArgs(api, args);
            return { status_emoji: saved.emoji, status_text: saved.text };
          });
        },
      },
    },
    {
      label: 'Toggle Do Not Disturb',
      icon: BellOff,
      action: async () => {
        setPromptError(null);
        // Closed meanwhile, or closed and open again: a late answer leaves the window and the keyboard alone.
        const submission = promptSubmission.current;
        try {
          await saveStatus(async () => ((await toggleDnd(api, user?.status_text ?? null)).dndOn ? DO_NOT_DISTURB : NO_STATUS));
          if (submission === promptSubmission.current) closeAndReturn();
        } catch {
          // It stays open and says so, as for a document that could not be made.
          const message = 'Do Not Disturb could not be changed. Try again.';
          if (submission === promptSubmission.current) setPromptError(message); else toast({ message, tone: 'error', once: 'own-status' });
        }
      },
    },
    {
      label: 'Toggle dark mode',
      icon: Sun,
      action: () => { toggleTheme(); closeAndReturn(); },
    },
    {
      label: 'Open appearance settings',
      icon: Palette,
      action: () => { go('/settings/appearance'); close(); },
    },
    {
      label: 'Ask Defty',
      icon: Bot,
      action: async () => { await openDeftyDm(api, openDmWith, deftyUserId); close(); },
    },
    {
      label: 'Open settings',
      icon: Settings,
      action: () => { go('/settings'); close(); },
    },
    {
      label: 'Go to Calendar',
      icon: CalendarDays,
      action: () => { go('/calendar'); close(); },
    },
    {
      label: 'Print / Save as PDF',
      icon: Printer,
      action: () => {
        close();
        window.setTimeout(() => {
          if (pathname.startsWith('/d/')) void printCurrentDocument();
          else window.print();
        }, 0);
      },
    },
  ], [router, go, pathname, toggleTheme, user?.status_text, saveStatus, openDmWith, deftyUserId, close, closeAndReturn, toast]);

  // Keyboard shortcut: Cmd/Ctrl+K or Cmd/Ctrl+P (respects editor selection link handler via defaultPrevented)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isQuickFindShortcut(e)) {
        e.preventDefault();
        // Closing goes through close(): the prompt, its error and any answer still on its way are dropped too.
        if (openRef.current) closeAndReturn();
        // It would lie behind an open window, and take the keys from it.
        else if (!isWindowOpen()) show();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [closeAndReturn, show]);

  useEffect(() => {
    const openHandler = () => {
      show();
      // Already open: back to the field.
      inputRef.current?.focus();
    };
    document.addEventListener(OPEN_COMMAND_PALETTE_EVENT, openHandler as EventListener);
    return () => document.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, openHandler as EventListener);
  }, [show]);

  // The keyboard is in the field before the palette is drawn, so no key pressed right after opening is lost.
  useLayoutEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    // The bell's list would lie over the results.
    document.dispatchEvent(new CustomEvent(SEARCH_OPENED_EVENT));
  }, [open]);

  // Debounced search
  useEffect(() => {
    const requestId = ++searchRequestRef.current;
    setSearchNotice(null);
    setMessagesCursor(null);
    setLoadingMoreMessages(false);
    setMoreMessagesError(null);
    selectAfterLoadRef.current = null;
    if (searchParams === null) {
      setSearching(false);
      setResults(NO_RESULTS);
      return;
    }
    setSearching(true);
    setResults(NO_RESULTS);
    const timer = setTimeout(async () => {
      try {
        const res = await api.get(`/api/search?${searchParams}`);
        if (!res.ok) throw new Error('Search unavailable');
        if (res.ok) {
          const data = await res.json();
          if (requestId !== searchRequestRef.current) return;
          setSearchNotice(moduleSearchNotice(data));
          setResults({
            spaces: data.spaces ?? [],
            tasks: data.tasks ?? [],
            people: data.people ?? [],
            messages: data.messages ?? [],
            tags: data.tags ?? [],
            modules: data.modules ?? [],
            wiki: data.wiki ?? [],
            documents: paletteDocuments(data),
            decisions: data.decisions ?? [],
            files: paletteFiles(data),
          });
          setMessagesCursor(typeof data.messages_next_cursor === 'string' ? data.messages_next_cursor : null);
        }
      } catch {
        if (requestId === searchRequestRef.current) setSearchNotice('Search is unavailable. Please try again.');
      } finally {
        if (requestId === searchRequestRef.current) setSearching(false);
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [searchParams]);

  // "Show more messages": the next page of the messages group, added under the ones listed.
  const loadMoreMessages = useCallback(async (selectIndex: number) => {
    if (!messagesCursor || loadingMoreMessages || searchParams === null) return;
    const requestId = searchRequestRef.current;
    setLoadingMoreMessages(true);
    setMoreMessagesError(null);
    try {
      const res = await api.get(`/api/search/messages?${searchParams}&cursor=${encodeURIComponent(messagesCursor)}&limit=20`);
      if (!res.ok) throw new Error('Search unavailable');
      const data = await res.json();
      if (requestId !== searchRequestRef.current) return;
      const page: SearchResults['messages'] = Array.isArray(data.messages) ? data.messages : [];
      selectAfterLoadRef.current = selectIndex;
      setResults((current) => {
        const listed = new Set(current.messages.map((message) => message.id));
        return { ...current, messages: [...current.messages, ...page.filter((message) => !listed.has(message.id))] };
      });
      setMessagesCursor(typeof data.next_cursor === 'string' ? data.next_cursor : null);
    } catch {
      if (requestId === searchRequestRef.current) setMoreMessagesError('More messages could not be loaded. Please try again.');
    } finally {
      if (requestId === searchRequestRef.current) setLoadingMoreMessages(false);
    }
  }, [messagesCursor, loadingMoreMessages, searchParams]);

  // Build flat items list for keyboard navigation
  const flatItems = useMemo(() => {
    if (mode === 'prompt') return [];
    if (mode === 'commands') {
      const commandQuery = query.slice(1).toLowerCase().trim();
      return COMMANDS
        .filter((c) => !commandQuery || c.label.toLowerCase().includes(commandQuery))
        .map((c, i) => ({ type: 'command' as const, item: c, index: i }));
    }
    if (step.kind !== 'search') return choices.items.map((item, index) => ({ type: 'filterChoice', item, index }));
    const items: { type: string; item: any; index: number }[] = [];
    let idx = 0;
    results.spaces.forEach((s) => items.push({ type: 'space', item: s, index: idx++ }));
    results.tasks.forEach((t) => items.push({ type: 'task', item: t, index: idx++ }));
    results.people.forEach((p) => items.push({ type: 'person', item: p, index: idx++ }));
    results.messages.forEach((m) => items.push({ type: 'message', item: m, index: idx++ }));
    if (messagesCursor && results.messages.length > 0) items.push({ type: 'moreMessages', item: { id: 'more-messages' }, index: idx++ });
    results.tags.forEach((t) => items.push({ type: 'tag', item: t, index: idx++ }));
    results.modules.forEach((moduleRecord) => items.push({ type: 'moduleRecord', item: moduleRecord, index: idx++ }));
    (results.wiki ?? []).forEach((w) => items.push({ type: 'wiki', item: w, index: idx++ }));
    results.documents.forEach((d) => items.push({ type: 'document', item: d, index: idx++ }));
    (results.decisions ?? []).forEach((d) => items.push({ type: 'decision', item: d, index: idx++ }));
    results.files.forEach((f) => items.push({ type: 'file', item: f, index: idx++ }));
    return items;
  }, [mode, query, results, messagesCursor, COMMANDS, step.kind, choices.items]);

  // Reset selected index when results change (after "Show more", to the first new message)
  useEffect(() => {
    const keep = selectAfterLoadRef.current;
    selectAfterLoadRef.current = null;
    setSelectedIndex(keep !== null && keep < flatItems.length ? keep : 0);
  }, [flatItems.length]);
  // Other choices for a filter start at the first; where a typed name fits several, at none, so Enter never guesses.
  useEffect(() => {
    if (step.kind !== 'search') setSelectedIndex(choices.ambiguous ? -1 : 0);
  }, [step.kind, choices.items, choices.ambiguous]);

  // Escape from a prompt rolls back to the commands list, not all the
  // way out — gives the user a way to cancel without re-typing `>`.
  const escape = useCallback(() => {
    if (!activePrompt) { closeAndReturn(); return; }
    setActivePrompt(null);
    setPromptError(null);
    promptSubmission.current += 1;
    setQuery('/');
    inputRef.current?.focus();
  }, [activePrompt, closeAndReturn]);

  // Escape is heard wherever the keyboard is: a click on an empty part of the palette, or Tab, leaves the field.
  useLayoutEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      escape();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, escape]);

  // Keyboard navigation
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        if (activePrompt) return;
        e.preventDefault();
        setSelectedIndex((prev) => Math.min(prev + 1, flatItems.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        if (activePrompt) return;
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Backspace' && mode === 'search' && filters.length > 0) {
        const field = inputRef.current;
        if (field && field.selectionStart === 0 && field.selectionEnd === 0) {
          e.preventDefault();
          removeFilter(filters[filters.length - 1]!.key);
          return;
        }
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        // Prompt mode: submit the typed args (current query) to the active prompt.
        if (activePrompt) {
          const args = query.trim();
          if (!args) return; // require at least something
          // A refused action stays open and says why (for example the workspace's reminder limit); a late answer for a prompt that
          // was left meanwhile is dropped.
          setPromptError(null);
          const submission = ++promptSubmission.current;
          void Promise.resolve().then(() => activePrompt.submit(args)).then(
            () => { if (submission === promptSubmission.current) closeAndReturn(); },
            (error: unknown) => { if (submission === promptSubmission.current) setPromptError(error instanceof Error ? error.message : 'That did not work'); },
          );
          return;
        }
        const selected = flatItems[selectedIndex];
        if (!selected) return;
        if (selected.type === 'filterChoice') {
          chooseFilter(selected.item as FilterSuggestion);
        } else if (selected.type === 'command') {
          const cmd = selected.item as Command;
          if (cmd.prompt) {
            // Enter sub-mode: blank the input, swap to prompt placeholder. What a command before it answers is not for this one.
            promptSubmission.current += 1;
            setActivePrompt({ label: cmd.label, placeholder: cmd.prompt.placeholder, submit: cmd.prompt.submit });
            setPromptError(null);
            setQuery('');
            return;
          }
          if (cmd.action) void Promise.resolve(cmd.action());
        } else if (selected.type === 'space') {
          go(`/chat?space=${selected.item.id}`);
          close();
        } else if (selected.type === 'task') {
          const t = selected.item;
          go(`/tasks?task=${t.project_prefix}-${t.number}`);
          close();
        } else if (selected.type === 'person') {
          void openDmWith(selected.item.id).finally(close);
        } else if (selected.type === 'message') {
          const m = selected.item;
          go(`/chat?space=${m.space_id}&message=${m.id}`);
          close();
        } else if (selected.type === 'moreMessages') {
          void loadMoreMessages(selectedIndex);
        } else if (selected.type === 'tag') {
          go(`/settings/tags?tag=${selected.item.id}`);
          close();
        } else if (selected.type === 'moduleRecord') {
          const url = selected.item.url;
          if (isSafeInternalPath(url)) go(url);
          close();
        } else if (selected.type === 'wiki') {
          const slug = selected.item.slug;
          go(slug ? `/knowledge?slug=${slug}` : '/knowledge');
          close();
        } else if (selected.type === 'decision') {
          const slug = selected.item.slug;
          go(slug ? `/knowledge?slug=${slug}` : '/knowledge');
          close();
        } else if (selected.type === 'document') {
          go((selected.item as PaletteDocument).href);
          close();
        } else if (selected.type === 'file') {
          go((selected.item as PaletteFile).href);
          close();
        }
      }
    },
    [flatItems, selectedIndex, go, close, closeAndReturn, activePrompt, query, openDmWith, loadMoreMessages, mode, filters, removeFilter, chooseFilter]
  );

  // Scroll selected item into view
  useEffect(() => {
    if (!resultsRef.current) return;
    const el = resultsRef.current.querySelector(`[data-index="${selectedIndex}"]`);
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  if (!open) return null;

  const hasResults = flatItems.length > 0;
  // The messages group's rows: its messages, and "Show more messages" while more match.
  const messageRows = results.messages.length + (messagesCursor && results.messages.length > 0 ? 1 : 0);
  const hasQuery = words.length > 0 || filters.length > 0;
  const choosing = step.kind !== 'search';

  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center pb-3 pt-[20vh]"
      style={{ background: 'rgba(0, 0, 0, 0.5)', backdropFilter: 'blur(12px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeAndReturn();
      }}
    >
      {/* Never taller than the room below it: on a short screen the results give way, and scroll. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        onKeyDown={(e) => handleFocusTrap(e, e.currentTarget)}
        className="flex max-h-full w-[calc(100vw-2rem)] max-w-[640px] flex-col overflow-hidden"
        style={{
          background: 'var(--glass-bg)',
          backdropFilter: 'var(--glass-blur)',
          boxShadow: 'var(--glass-shadow)',
          borderRadius: 'var(--radius-xl)',
        }}
      >
        {/* Search input */}
        <div
          className="flex flex-shrink-0 items-center gap-3 px-4"
          style={{ height: '52px' }}
        >
          <div
            className="flex items-center justify-center w-6 h-6 rounded-md flex-shrink-0"
            style={{ background: 'var(--accent-fill)' }}
          >
            <Search size={12} strokeWidth={2} style={{ color: '#fff' }} />
          </div>
          {activePrompt && (
            <span
              className="text-[11px] px-2 py-1 rounded flex-shrink-0"
              style={{ background: 'var(--surface-container-highest)', color: 'var(--on-surface-variant)', fontFamily: 'var(--font-mono)' }}
            >
              {activePrompt.label}
            </span>
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyDown={handleKeyDown}
            placeholder={activePrompt ? activePrompt.placeholder : 'Search anything...'}
            aria-describedby={promptError ? 'command-palette-prompt-error' : undefined}
            role="combobox"
            aria-expanded={choosing && choices.items.length > 0}
            aria-controls={choosing ? FILTER_CHOICES_ID : undefined}
            aria-autocomplete="list"
            aria-activedescendant={choosing && choices.items[selectedIndex] ? filterChoiceId(selectedIndex) : undefined}
            className="flex-1 bg-transparent text-[13px] outline-none pointer-coarse:min-h-11 pointer-coarse:rounded-[var(--radius-md)] pointer-coarse:px-2"
            style={{
              color: 'var(--on-surface)',
            }}
          />
          <button
            onClick={closeAndReturn}
            className="deft-control flex flex-shrink-0 items-center justify-center"
          >
            <kbd
              className="deft-key px-1.5 py-0.5 pointer-coarse:hidden"
              style={{
                background: 'var(--surface-container-highest)',
                color: 'var(--on-surface-variant)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              ESC
            </kbd>
            {/* A phone has no such key. */}
            <span className="hidden pointer-coarse:block"><X size={16} aria-hidden="true" /><span className="sr-only">Close</span></span>
          </button>
        </div>
        {promptError && (
          <p id="command-palette-prompt-error" role="alert" className="px-4 py-2 text-[12px]" style={{ color: 'var(--error)' }}>
            {promptError}
          </p>
        )}

        {mode === 'search' && <FilterBar filters={filters} onStart={startFilter} onRemove={removeFilter} />}
        <span role="status" className="sr-only">
          {filters.map((filter) => `${FILTER_LABEL[filter.key]}: ${filter.label}`).join(', ')}
        </span>

        {/* Results */}
        <div
          ref={resultsRef}
          className="max-h-[360px] min-h-0 overflow-y-auto py-2"
        >
          {mode === 'prompt' ? (
            <div className="py-6 text-center">
              <p className="text-[12px]" style={{ color: 'var(--outline)' }}>
                Press <kbd className="px-1.5 py-0.5 rounded mx-1" style={{ background: 'var(--surface-container-highest)', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem' }}>↵</kbd>
                to submit · <kbd className="px-1.5 py-0.5 rounded mx-1" style={{ background: 'var(--surface-container-highest)', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem' }}>esc</kbd>
                to go back
              </p>
            </div>
          ) : mode === 'commands' ? (
            <>
              <div className="px-3 py-1.5">
                <span
                  className="text-[11px] font-semibold uppercase"
                  style={{ color: 'var(--outline)', letterSpacing: '0.05em', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem' }}
                >
                  Commands
                </span>
              </div>
              {flatItems.map((entry, i) => {
                const cmd = entry.item as Command;
                const isSelected = i === selectedIndex;
                return (
                  <button
                    key={cmd.label}
                    data-index={i}
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => {
                      if (cmd.prompt) {
                        promptSubmission.current += 1;
                        setActivePrompt({ label: cmd.label, placeholder: cmd.prompt.placeholder, submit: cmd.prompt.submit });
                        setPromptError(null);
                        setQuery('');
                        // The pressed row is gone, and the words go into the field.
                        inputRef.current?.focus();
                      } else if (cmd.action) {
                        void Promise.resolve(cmd.action());
                      }
                    }}
                    onMouseEnter={() => setSelectedIndex(i)}
                  >
                    <cmd.icon size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                    <span className="text-[13px]">{cmd.label}</span>
                    {cmd.prompt && (
                      <span className="ml-auto text-[11px]" style={{ color: 'var(--outline)' }}>
                        ↵ to enter
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          ) : step.kind !== 'search' ? (
            <FilterChoiceList
              filterKey={step.token.key}
              choices={choices}
              selectedIndex={selectedIndex}
              onSelect={setSelectedIndex}
              onChoose={chooseFilter}
            />
          ) : hasQuery && hasResults ? (
            <>
              {searchNotice && <p role="status" className="px-4 py-3 text-xs" style={{ color: 'var(--on-surface-variant)' }}>{searchNotice}</p>}
              {/* Spaces */}
              <ResultGroup
                title="Spaces"
                icon={Hash}
                items={results.spaces}
                startIndex={0}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item, isSelected) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(`/chat?space=${item.id}`); close(); }}
                  >
                    {isDirectChat(item.type) ? (
                      <>
                        <MessageCircle size={14} strokeWidth={1.5} aria-label="Direct message" role="img" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
                        <span className="min-w-0 flex-1 truncate text-[13px]">{item.label ?? item.name}</span>
                      </>
                    ) : (
                      <span
                        className="text-[11px] px-1.5 py-0.5 rounded"
                        style={{ background: 'var(--surface-container-highest)', color: 'var(--on-surface-variant)', fontFamily: 'var(--font-mono)' }}
                      >
                        # {item.name}
                      </span>
                    )}
                  </button>
                )}
              />
              {/* Tasks */}
              <ResultGroup
                title="Tasks"
                icon={CheckSquare}
                items={results.tasks}
                startIndex={results.spaces.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item, isSelected) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(`/tasks?task=${item.project_prefix}-${item.number}`); close(); }}
                  >
                    <span
                      className="text-[11px] px-1.5 py-0.5 rounded flex-shrink-0"
                      style={{ background: 'var(--surface-container-highest)', color: 'var(--on-surface-variant)', fontFamily: 'var(--font-mono)' }}
                    >
                      {item.project_prefix}-{item.number}
                    </span>
                    <span className="text-[13px] flex-1 truncate">{item.title}</span>
                    <span className="text-[11px]" style={{ color: 'var(--outline)' }}>{formatStatus(item.status)}</span>
                  </button>
                )}
              />
              {/* People */}
              <ResultGroup
                title="People"
                icon={User}
                items={results.people}
                startIndex={results.spaces.length + results.tasks.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item, isSelected) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { void openDmWith(item.id).finally(close); }}
                  >
                    <User size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                    <span className="text-[13px] flex-1 truncate">{item.name}</span>
                    {presence.get(item.id) === 'online' && (
                      <span
                        className="text-[11px] font-semibold uppercase px-1.5 py-0.5 rounded"
                        style={{ background: 'rgba(48, 164, 108, 0.15)', color: 'var(--status-green)', letterSpacing: '0.05em' }}
                      >
                        Active
                      </span>
                    )}
                    {presence.get(item.id) === 'idle' && <span className="text-[11px]" style={{ color: 'var(--outline)' }}>Idle</span>}
                  </button>
                )}
              />
              {/* Messages */}
              <ResultGroup
                title="Messages"
                icon={MessageSquare}
                items={results.messages}
                startIndex={results.spaces.length + results.tasks.length + results.people.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item, isSelected) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(`/chat?space=${item.space_id}&message=${item.id}`); close(); }}
                  >
                    <MessageSquare size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                    <span className="text-[13px] flex-1 truncate">{attentionPreview(item.content)}</span>
                    <span className="max-w-[45%] truncate text-[11px]" style={{ color: 'var(--outline)' }}>{isDirectChat(item.space_type) ? item.space_label ?? item.space_name : `#${item.space_name}`}</span>
                  </button>
                )}
              />
              {/* More messages (S1): the next page of the messages group. */}
              {messagesCursor && results.messages.length > 0 && (() => {
                const moreIndex = results.spaces.length + results.tasks.length + results.people.length + results.messages.length;
                const isSelected = moreIndex === selectedIndex;
                return (
                  <div data-index={moreIndex} onMouseEnter={() => setSelectedIndex(moreIndex)}>
                    <button
                      type="button"
                      data-more-messages=""
                      className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                      style={{
                        background: isSelected ? 'var(--bg-hover)' : 'transparent',
                        color: 'var(--primary)',
                        transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                      }}
                      // Not `disabled`: a click on a disabled button moves the focus out of the search box.
                      // A second click while loading is ignored by loadMoreMessages.
                      aria-disabled={loadingMoreMessages}
                      aria-busy={loadingMoreMessages}
                      // Keep the focus in the search box, where the arrows, Enter and Escape are heard.
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { void loadMoreMessages(moreIndex); }}
                    >
                      <MessageSquare size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                      <span className="text-[13px] flex-1 truncate">{loadingMoreMessages ? 'Loading more messages…' : 'Show more messages'}</span>
                    </button>
                  </div>
                );
              })()}
              {moreMessagesError && <p role="status" className="px-4 py-2 text-xs" style={{ color: 'var(--on-surface-variant)' }}>{moreMessagesError}</p>}
              {/* Tags */}
              <ResultGroup
                title="Tags"
                icon={Tag}
                items={results.tags}
                startIndex={results.spaces.length + results.tasks.length + results.people.length + messageRows}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item, isSelected) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(`/settings/tags?tag=${item.id}`); close(); }}
                  >
                    <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: item.color || 'var(--outline)' }} />
                    <span className="text-[13px]">#{item.name}</span>
                  </button>
                )}
              />
              {/* Module records */}
              <ResultGroup
                title="Apps"
                icon={Boxes}
                items={results.modules ?? []}
                startIndex={results.spaces.length + results.tasks.length + results.people.length + messageRows + results.tags.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item: ModuleSearchResult, isSelected: boolean) => (
                  <button
                    className="deft-control min-h-11 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => {
                      if (isSafeInternalPath(item.url)) go(item.url);
                      close();
                    }}
                  >
                    <Boxes size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px]">{item.title}</span>
                      <span className="block truncate text-[11px]" style={{ color: 'var(--outline)' }}>{item.module_name} · {item.collection_name}</span>
                    </span>
                  </button>
                )}
              />
              {/* Knowledge (Wiki) */}
              <ResultGroup
                title="Knowledge"
                icon={BookOpen}
                items={results.wiki ?? []}
                startIndex={results.spaces.length + results.tasks.length + results.people.length + messageRows + results.tags.length + (results.modules ?? []).length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item: WikiResult, isSelected: boolean) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(item.slug ? `/knowledge?slug=${item.slug}` : '/knowledge'); close(); }}
                  >
                    <BookOpen size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                    <span className="text-[13px] flex-1 truncate">{item.title}</span>
                    {item.type && (
                      <span className="text-[11px]" style={{ color: 'var(--outline)' }}>{item.type}</span>
                    )}
                  </button>
                )}
              />
              {/* Documents */}
              <ResultGroup
                title="Documents"
                icon={FileText}
                items={results.documents}
                startIndex={results.spaces.length + results.tasks.length + results.people.length + messageRows + results.tags.length + (results.modules ?? []).length + (results.wiki ?? []).length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item: PaletteDocument, isSelected: boolean) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(item.href); close(); }}
                  >
                    <span className="flex-shrink-0 text-[13px] leading-none">
                      {item.icon ?? <FileText size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />}
                    </span>
                    <span className="text-[13px] flex-1 truncate">{item.title}</span>
                  </button>
                )}
              />
              {/* Decisions */}
              <ResultGroup
                title="Decisions"
                icon={Scale}
                items={results.decisions ?? []}
                startIndex={results.spaces.length + results.tasks.length + results.people.length + messageRows + results.tags.length + (results.modules ?? []).length + (results.wiki ?? []).length + results.documents.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item: DecisionResult, isSelected: boolean) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(item.slug ? `/knowledge?slug=${item.slug}` : '/knowledge'); close(); }}
                  >
                    <Scale size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
                    <span className="text-[13px] flex-1 truncate">{item.title}</span>
                  </button>
                )}
              />
              {/* Files in drives */}
              <ResultGroup
                title="Files"
                icon={FileText}
                items={results.files}
                startIndex={flatItems.length - results.files.length}
                selectedIndex={selectedIndex}
                setSelectedIndex={setSelectedIndex}
                renderItem={(item: PaletteFile, isSelected: boolean) => (
                  <button
                    className="deft-control min-h-9 w-full flex items-center gap-3 px-4 text-left"
                    style={{
                      background: isSelected ? 'var(--bg-hover)' : 'transparent',
                      color: 'var(--on-surface)',
                      transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                    onClick={() => { go(item.href); close(); }}
                  >
                    <span className="flex-shrink-0" style={{ color: 'var(--outline)' }}><DriveFileIcon name={item.name} mimeType={item.mimeType} size={14} /></span>
                    <span className="text-[13px] flex-1 truncate">{item.name}</span>
                    <span className="max-w-[45%] truncate text-[11px]" style={{ color: 'var(--outline)' }}>{item.place}</span>
                  </button>
                )}
              />
            </>
          ) : hasQuery && !hasResults ? (
            <div className="py-8 text-center">
              <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
                {searching ? 'Searching…' : searchNotice || (filters.length > 0 ? 'No messages match.' : <>No results for &ldquo;{words}&rdquo;</>)}
              </p>
            </div>
          ) : (
            <div className="py-8 text-center">
              <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
                Start typing to search...
              </p>
              <p className="text-[11px] mt-1" style={{ color: 'var(--outline)' }}>
                Type <kbd className="px-1 py-0.5 rounded" style={{ background: 'var(--surface-container-highest)', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem' }}>/</kbd> for commands
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="hidden md:flex flex-shrink-0 items-center justify-between px-4 py-2"
          style={{ fontFamily: 'var(--font-mono)', fontSize: '0.6875rem', color: 'var(--outline)' }}
        >
          <span>↑↓ to navigate &nbsp; ↵ to select</span>
        </div>
      </div>
    </div>
  );
}

function ResultGroup({
  title,
  icon: Icon,
  items,
  startIndex,
  selectedIndex,
  setSelectedIndex,
  renderItem,
}: {
  title: string;
  icon: any;
  items: any[];
  startIndex: number;
  selectedIndex: number;
  setSelectedIndex: (i: number) => void;
  renderItem: (item: any, isSelected: boolean) => React.ReactNode;
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <div className="px-3 py-1.5">
        <span
          className="text-[11px] font-semibold uppercase"
          style={{ color: 'var(--outline)', letterSpacing: '0.05em', fontFamily: 'var(--font-mono)', fontSize: '0.6875rem' }}
        >
          {title}
        </span>
      </div>
      {items.map((item, i) => {
        const globalIndex = startIndex + i;
        const isSelected = globalIndex === selectedIndex;
        return (
          <div
            key={item.id}
            data-index={globalIndex}
            onMouseEnter={() => setSelectedIndex(globalIndex)}
          >
            {renderItem(item, isSelected)}
          </div>
        );
      })}
    </div>
  );
}
