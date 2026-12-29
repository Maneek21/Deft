import { getSchema } from '@tiptap/core';
import { DOMParser, DOMSerializer, type Schema } from '@tiptap/pm/model';
import { Callout } from './blocks/callout';
import { CodeBlock } from './blocks/code-block';
import { Toggle, ToggleContent, ToggleSummary } from './blocks/toggle';
import { createBaseExtensions } from './shared-config';

export function taskDescriptionExtensions() {
  return [
    ...createBaseExtensions({
      surface: 'task',
      placeholder: 'Add a description... Type / for commands.',
      disable: ['codeBlock'],
    }),
    Callout, Toggle, ToggleSummary, ToggleContent, CodeBlock,
  ];
}

let schema: Schema | undefined;
const equivalents: Record<string, string> = { b: 'strong', i: 'em', del: 's', strike: 's' };

// Compare content kinds and attributes. The editor adds wrappers and classes, merges
// adjacent marks, omits list defaults and writes a placeholder for a mention's label.
function features(root: ParentNode) {
  const parts = new Set<string>();
  for (const element of root.querySelectorAll('*')) {
    const tag = equivalents[element.localName] ?? element.localName;
    // Formatting inside code is flattened even if the same mark survives elsewhere.
    const context = element.parentElement?.closest('pre, code');
    const kind = context ? `${context.localName} > ${tag}` : tag;
    parts.add(kind);
    for (const { name, value } of element.attributes) {
      if (name === 'class') {
        // A link is drawn with the app's own class, so a class from its content is no loss.
        if (tag === 'a') continue;
        for (const token of element.classList) parts.add(`${kind}.${token}`);
        continue;
      }
      if (tag === 'ol' && (name === 'start' || name === 'type') && value === '1') continue;
      parts.add(`${kind} ${name}=${name === 'open' ? '' : value}`);
    }
  }
  return parts;
}

// Compare disposable trees only. A mention's label is filled in at read time,
// and the editor generates a callout's emoji when an import omits it.
function comparableText(root: ParentNode) {
  for (const mention of root.querySelectorAll('span[data-deft-ref-kind][data-deft-ref-id]')) {
    mention.textContent = mention.getAttribute('data-deft-ref-id');
  }
  for (const emoji of root.querySelectorAll('div[data-callout] > .deft-callout-emoji')) {
    if (emoji.textContent === (emoji.parentElement?.getAttribute('data-emoji') || '💡')) emoji.remove();
  }
  // The editor drops spaces at the edge of a line and between blocks. The page never shows them either.
  return root.textContent?.replace(/\s+/g, '');
}

/** Null means the editor can keep the description. Otherwise return the original for the sanitised reader. */
export function taskDescriptionPreview(html: string): string | null {
  if (!html || typeof document === 'undefined') return null;
  const source = document.createElement('template');
  source.innerHTML = html;
  try {
    schema ??= getSchema(taskDescriptionExtensions());
    // ProseMirror can rearrange lists during parsing. Leave the original intact for the reader.
    const input = source.content.cloneNode(true) as DocumentFragment;
    const parsed = DOMParser.fromSchema(schema).parse(input);
    const output = DOMSerializer.fromSchema(schema).serializeFragment(parsed.content, { document: source.content.ownerDocument });
    const kept = features(output);
    // A DOM round-trip already folds tag names to lowercase, and the editor removes fragment comments.
    if (!/<!--|<\/?[a-z]*[A-Z]/.test(html)
      && [...features(source.content)].every(part => kept.has(part)) && comparableText(input) === comparableText(output)) return null;
  } catch {
    // If the schema cannot read the saved version, leave it intact.
  }

  // The reader removes inputs and data-checked. Show the ticks as text, never as editable controls.
  for (const item of source.content.querySelectorAll('li[data-checked], li[data-type="taskItem"]')) {
    const input = item.querySelector(':scope > label > input, :scope > input');
    const checked = item.getAttribute('data-checked') ?? String(!!input?.hasAttribute('checked'));
    input?.remove();
    const line = item.querySelector(':scope > p, :scope > div > p') ?? item;
    line.prepend(checked === 'true' ? '☑ ' : '☐ ');
  }
  for (const box of source.content.querySelectorAll('input[type="checkbox"]')) {
    box.replaceWith(box.hasAttribute('checked') ? '☑ ' : '☐ ');
  }
  return source.innerHTML;
}
