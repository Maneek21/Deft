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
      if (name === 'class' || name === 'contenteditable') continue;
      if (tag === 'ol' && (name === 'start' || name === 'type') && value === '1') continue;
      parts.add(`${kind} ${name}=${name === 'open' ? '' : value}`);
    }
  }
  return parts;
}

/** Null means the editor can keep the description. Otherwise return the original for the sanitised reader. */
export function taskDescriptionPreview(html: string): string | null {
  if (!html || typeof document === 'undefined') return null;
  const source = document.createElement('template');
  source.innerHTML = html;
  try {
    schema ??= getSchema(taskDescriptionExtensions());
    // ProseMirror can rearrange lists during parsing. Leave the original intact for the reader.
    const parsed = DOMParser.fromSchema(schema).parse(source.content.cloneNode(true));
    const output = DOMSerializer.fromSchema(schema).serializeFragment(parsed.content, { document: source.content.ownerDocument });
    const kept = features(output);
    if ([...features(source.content)].every(part => kept.has(part))) return null;
  } catch {
    // If the schema cannot read the saved version, leave it intact.
  }

  // Imports can omit the wrappers the editor normally writes around a callout.
  for (const callout of source.content.querySelectorAll('div[data-callout]')) {
    callout.classList.add('deft-callout');
    if (callout.querySelector(':scope > .deft-callout-emoji')) continue;
    const emoji = source.content.ownerDocument.createElement('span');
    emoji.className = 'deft-callout-emoji';
    emoji.textContent = callout.getAttribute('data-emoji') || '💡';
    const body = source.content.ownerDocument.createElement('div');
    body.className = 'deft-callout-body';
    Array.from(callout.childNodes).forEach(child => body.appendChild(child));
    callout.append(emoji, body);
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
