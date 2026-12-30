/**
 * @deft/doc-schema: the document schema and its conversions, shared by the
 * web editor and the API. The root entry is for the server (it loads
 * happy-dom, Yjs and node:crypto). The browser imports only the React-free,
 * DOM-free subpaths: `@deft/doc-schema/extensions` and `/nodes/*`, and the
 * import-free `/proposal-order` and `/templates-data` (the built-in template
 * definitions) and `/embeds`.
 */
export { BLOCK_ID_TYPES, documentSchemaExtensions, getDocumentSchema } from './extensions';
export {
  DOCUMENT_FRAGMENT,
  EMPTY_DOCUMENT,
  applyJsonToYDoc,
  jsonToText,
  jsonToYDoc,
  normalizeJson,
  removeFileImageSources,
  withoutFileImageSources,
  correctStrayContent,
  yDocToJson,
} from './convert';
export { isTextItem, plainWords } from './live-text';
export { htmlToJson, htmlToJsonForImport, inOneWindow, jsonToHtml, openLockedHtmlWindow } from './html';
export { jsonToMarkdown, markdownToJson, markdownToJsonForImport } from './markdown';
export { BLOCK_ID_COMMENT, blockHash, ensureBlockIds, topLevelBlocks } from './blocks';
export { BUILT_IN_TEMPLATES, templateJson, withFreshBlockIds, type BuiltInTemplateKey } from './templates';
export { Callout } from './nodes/callout';
export { DocumentImage } from './nodes/document-image';
export { NativeMention } from './nodes/native-mention';
export { TableOfContents } from './nodes/table-of-contents';
export { TaskView } from './nodes/task-view';
export { Toggle, ToggleContent, ToggleSummary } from './nodes/toggle';
export { embedFromAddress, embedFromRef, embedLinkParagraph, embedOfNode, embedPlainLink } from './embeds';
