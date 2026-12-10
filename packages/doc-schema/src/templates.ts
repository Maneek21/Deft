import type { JSONContent } from '@tiptap/core';
import { BLOCK_ID_TYPES } from './extensions';
import { ensureBlockIds } from './blocks';
import { markdownToJson } from './markdown';
import { BUILT_IN_TEMPLATES, type BuiltInTemplateKey } from './templates-data';

export { BUILT_IN_TEMPLATES, type BuiltInTemplateKey } from './templates-data';

const blockIdTypes = new Set<string>(BLOCK_ID_TYPES);

/**
 * A copy of `json` with every block id dropped and a new one given to each
 * block, so a document made from a template shares no id with it.
 */
export function withFreshBlockIds(json: JSONContent): JSONContent {
  const strip = (node: JSONContent): JSONContent => {
    const copy: JSONContent = { ...node };
    if (blockIdTypes.has(node.type ?? '') && node.attrs) {
      const { id: _id, ...rest } = node.attrs;
      copy.attrs = rest;
    }
    if (node.content) copy.content = node.content.map(strip);
    return copy;
  };
  return ensureBlockIds(strip(json));
}

/** The built-in template's content: its Markdown as JSON, with fresh block ids on every call. */
export function templateJson(key: BuiltInTemplateKey): JSONContent {
  const template = BUILT_IN_TEMPLATES.find((candidate) => candidate.key === key);
  if (!template) throw new Error(`Unknown template ${key}`);
  return withFreshBlockIds(markdownToJson(template.markdown));
}
