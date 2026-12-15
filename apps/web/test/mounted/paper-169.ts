// A document's page as 0.3.0-preview.169 drew it, for the paper test in src/lib/document-page-mounted.test.ts: the
// classes are copied from that release (document-page.tsx, document-header.tsx, task-view-node.tsx, menu-select.tsx).
// The test puts the document's own blocks into it and compares where every word lands on paper.

export type PaperRow = { key: string; title: string; status: string; assignee: string; priority: string; due: string; project: string; menu: boolean };

const INK = 'color:var(--on-surface)';
const QUIET = 'color:var(--on-surface-variant)';
const LINE = 'border-color:var(--outline-variant)';
const SECONDARY = 'hidden shrink-0 sm:flex sm:items-center print:flex print:items-center';
/** Inter was the app's face, and a table had its digits as they come. */
const FACE = "--font-sans:'Inter',-apple-system,BlinkMacSystemFont,sans-serif;font-family:var(--font-sans)";

export const PAPER_EDITOR_CLASS = 'tiptap ProseMirror deft-editor deft-document-editor min-h-[40vh] outline-none';

const menu = (value: string) => `<button type="button" class="deft-control deft-control-sm text-[12.5px] inline-flex items-center justify-between gap-2 rounded-[10px] border py-0 pl-[10px] pr-2" style="${INK};border-color:transparent;background:transparent"><span>${value}</span><svg width="12" height="12" class="shrink-0"></svg></button>`;

const row = (r: PaperRow) => `<li class="flex min-h-[40px] min-w-0 items-center gap-2 border-t px-2 py-1 first:border-t-0 sm:gap-3" style="${LINE}">
<span class="hidden w-[72px] shrink-0 text-[12px] tabular-nums sm:inline print:inline" style="${QUIET}">${r.key}</span>
<a href="#" class="min-w-0 flex-1 truncate text-[13.5px] hover:underline" style="${INK}">${r.title}</a>
<span class="shrink-0">${r.menu ? menu(r.status) : `<span class="text-[12.5px]" style="${QUIET}">${r.status}</span>`}</span>
<span class="${SECONDARY} w-[140px]">${menu(r.assignee)}</span>
<span class="${SECONDARY} w-[64px] text-[12.5px]" style="${QUIET}">${r.priority}</span>
<span class="${SECONDARY} w-[64px] text-[12.5px]" style="${QUIET}">${r.due}</span>
<span class="${SECONDARY} w-[120px] truncate text-[12.5px]" style="${QUIET}">${r.project}</span>
</li>`.replace(/>\n</g, '><');

/** What stood inside the task view's node. */
export const paperTaskView = (rows: readonly PaperRow[]) => `<div class="min-w-0 rounded-[0.75rem] border" style="${LINE};background:var(--surface)"><div class="flex min-h-[40px] items-center justify-between gap-2 px-3 py-1"><span class="text-[13px] font-semibold" style="${INK}">Tasks</span></div><ul class="min-w-0 border-t" style="${LINE}">${rows.map(row).join('')}</ul></div>`;

/** The page around the document. The test fills the two empty places: the edited line and the editor. */
export const paperPage = (title: string) => `<main data-paper-169="" data-print-main="" class="min-w-0 flex-1 overflow-y-auto print:[&_table]:[font-variant-numeric:normal]!" style="${FACE}"><div class="mx-auto w-full min-w-0 max-w-3xl px-4 pb-16 pt-6 md:px-8 print:max-w-none print:px-0 print:py-0"><h1 class="block w-full min-w-0 bg-transparent text-[1.75rem] font-bold leading-tight outline-none [overflow-wrap:anywhere] md:text-[2rem]" style="${INK}">${title}</h1><div class="mb-6 mt-1 flex flex-wrap items-center gap-2"><p data-paper-edited="" class="text-[12px]" style="${QUIET}"></p></div><div class="min-w-0"><div data-paper-body=""></div></div></div></main>`;
