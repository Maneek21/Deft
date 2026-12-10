/**
 * The node types that carry a block id (`attrs.id`): every top-level block type. Its own module, with no TipTap
 * import, so browser code can tell a block's identity from its content (DOCS-UI polish2 r2: History's "Same as
 * current" leaves these ids out, and keeps every other id, such as a native mention's target).
 */
export const BLOCK_ID_TYPES = [
  'paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'table',
  'callout', 'details', 'image', 'taskView', 'horizontalRule', 'tableOfContents',
] as const;
