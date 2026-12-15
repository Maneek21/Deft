// How a document reads on screen (170). Text is 16 on 26, headings follow the type scale, and the blocks of a document
// stand 14px apart. Every rule here is for the screen: print and PDF keep the look `.deft-editor` gives them.
//
// `.deft-editor` in globals.css is unlayered and shared with chat and tasks, so a utility needs `!` to win over it. A
// block inside a run of agent edits has no margin (`.deft-agent-edit`), so that the run's tint has no gap: the same
// spacing is padding there.

/** Margins between the blocks of a document, outside a run of agent edits. */
const SPACING = [
  'not-print:[&>:is(p,ul,ol,blockquote,pre,table)+:is(p,ul,ol,blockquote):not([data-agent-run=middle],[data-agent-run=end])]:mt-3.5!',
  'not-print:[&>h1:not(:first-child,[data-agent-run=middle],[data-agent-run=end])]:mt-7!',
  'not-print:[&>h2:not(:first-child,[data-agent-run=middle],[data-agent-run=end])]:mt-6!',
  'not-print:[&>h3:not(:first-child,[data-agent-run=middle],[data-agent-run=end])]:mt-5.5!',
  'not-print:[&>:is(h1,h2,h3):not([data-agent-run=start],[data-agent-run=middle])]:mb-2!',
  'not-print:[&>hr]:my-6!',
];

/** The same distances as padding inside a run of agent edits. A heading straight after a heading adds none of its own. */
const RUN_SPACING = [
  'not-print:[&>:is(p,ul,ol,blockquote,pre,table)+:is(p,ul,ol):is([data-agent-run=middle],[data-agent-run=end])]:pt-3.5!',
  // A quote's panel has 8px padding of its own: the gap goes on top of it, so its text sits where it does outside a run.
  'not-print:[&>:is(p,ul,ol,blockquote,pre,table)+blockquote:is([data-agent-run=middle],[data-agent-run=end])]:pt-[22px]!',
  'not-print:[&>h1:is([data-agent-run=middle],[data-agent-run=end])]:pt-7!',
  'not-print:[&>h2:is([data-agent-run=middle],[data-agent-run=end])]:pt-6!',
  'not-print:[&>h3:is([data-agent-run=middle],[data-agent-run=end])]:pt-5.5!',
  'not-print:[&>:is(h1,h2,h3):is([data-agent-run=start],[data-agent-run=middle]):not(:has(+:is(h1,h2,h3)))]:pb-2!',
  'not-print:[&_[data-agent-highlight-label]]:mt-3.5!',
];

const TEXT = [
  'not-print:text-[16px]!',
  'not-print:leading-[26px]!',
  'not-print:[&_h1]:text-[23px]!',
  'not-print:[&_h1]:leading-[28px]!',
  'not-print:[&_h1]:font-semibold!',
  'not-print:[&_h2]:text-[20px]!',
  'not-print:[&_h2]:leading-[26px]!',
  'not-print:[&_h3]:text-[16px]!',
  'not-print:[&_h3]:leading-[22px]!',
  'not-print:[&_:is(ul,ol)]:pl-6!',
  'not-print:[&_li]:my-1!',
  'not-print:[&_code]:rounded-sm',
  'not-print:[&_code]:bg-[var(--surface-container-high)]',
  'not-print:[&_code]:px-1',
  'not-print:[&_code]:text-[14px]',
  'not-print:[&_pre]:my-3.5',
  'not-print:[&_pre]:overflow-x-auto',
  'not-print:[&_pre]:rounded-md',
  'not-print:[&_pre]:bg-[var(--surface-container-high)]',
  'not-print:[&_pre]:px-4',
  'not-print:[&_pre]:py-3',
  'not-print:[&_pre]:leading-[20px]',
  'not-print:[&_pre_code]:bg-transparent',
  'not-print:[&_pre_code]:p-0',
  'not-print:[&_pre_code]:text-[13px]',
];

/** A checkbox stands beside its text, and has no bullet before it, on paper too: the one rule here that print keeps. */
const CHECKLIST = [
  '[&_ul[data-type=taskList]]:list-none!',
  'not-print:[&_ul[data-type=taskList]]:pl-0!',
  'not-print:[&_ul[data-type=taskList]>li]:flex',
  'not-print:[&_ul[data-type=taskList]>li]:items-start',
  'not-print:[&_ul[data-type=taskList]>li]:gap-2.5',
  'not-print:[&_ul[data-type=taskList]>li>label]:shrink-0',
  'not-print:[&_ul[data-type=taskList]>li>div]:min-w-0',
  'not-print:[&_ul[data-type=taskList]>li>div]:flex-1',
  'not-print:[&_ul[data-type=taskList]_input]:accent-[var(--accent-fill)]',
  // On touch each box has a square of 44 px, and the rows are that tall, so no box covers the next. The text keeps its
  // place beside the box.
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li]:my-0!',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li]:gap-0',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>label]:-ml-3.5',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>label]:flex',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>label]:size-11',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>label]:items-center',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>label]:justify-center',
  'not-print:[@media_(pointer:coarse),(max-width:720px)]:[&_ul[data-type=taskList]>li>div]:pt-[9px]',
];

/** A table wider than the column scrolls by itself, so the page never moves sideways. Short columns stay short. */
const TABLE = [
  'not-print:[&_table]:block',
  'not-print:[&_table]:w-fit',
  // The editor gives a table a least width of 25 px for each column, inline.
  'not-print:[&_table]:min-w-0!',
  'not-print:[&_table]:max-w-full',
  'not-print:[&_table]:overflow-x-auto',
  'not-print:[&_table]:overflow-y-hidden',
  'not-print:[&_table]:my-3.5',
  'not-print:[&_table]:text-[13px]!',
  'not-print:[&_table]:leading-[18px]!',
  'not-print:[&_:is(td,th)]:min-w-10',
  'not-print:[&_:is(td,th)]:border-b',
  'not-print:[&_:is(td,th)]:border-[var(--outline-variant)]',
  'not-print:[&_:is(td,th)]:px-2.5!',
  'not-print:[&_:is(td,th)]:py-2!',
  'not-print:[&_:is(td,th)]:text-left',
  'not-print:[&_:is(td,th)]:align-top',
  'not-print:[&_th]:font-semibold',
];

/** The editor's and the read-only copy's body. */
export const DOCUMENT_BODY_CLASS = ['deft-editor deft-document-editor min-h-[40vh] outline-none', ...TEXT, ...SPACING, ...RUN_SPACING, ...CHECKLIST, ...TABLE].join(' ');

/** The page's column: 35rem of text (75 characters at 16px) and its side padding. The whole sheet of paper in print. */
export const DOCUMENT_COLUMN_CLASS = 'mx-auto w-full min-w-0 max-w-[calc(35rem+2.5rem)] px-5 pb-16 pt-8 md:pt-14 print:max-w-none print:px-0 print:py-0';
