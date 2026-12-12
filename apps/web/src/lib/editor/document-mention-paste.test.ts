import assert from 'node:assert/strict';
import test from 'node:test';
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { DOMParser } from '@tiptap/pm/model';
import { api } from '@/lib/api';
import { nativeMentionsAvailable } from '@/lib/native-mentions';
import { NativeMention } from './native-mention-extension';

// The clipboard parser needs just the span and its visible text node.
function clipboard(kind: string, label: string) {
  const attrs = new Map([['data-deft-ref-kind', kind], ['data-deft-ref-id', 'ref-1']]);
  const span = {
    nodeType: 1, nodeName: 'SPAN', matches: (selector: string) => selector === 'span[data-deft-ref-kind][data-deft-ref-id]',
    getAttribute: (name: string) => attrs.get(name) ?? null,
    firstChild: { nodeType: 3, nodeValue: label, nextSibling: null }, nextSibling: null,
  };
  return { firstChild: span } as unknown as HTMLElement;
}

test('document paste keeps labels as text with mentions off and resolves chips with mentions on', async t => {
  const parser = DOMParser.fromSchema(getSchema([Document, Paragraph, Text, NativeMention.configure({ surface: 'document' })]));
  const paste = (kind: string, label: string) => parser.parseSlice(clipboard(kind, label)).content.firstChild?.toJSON();
  assert.deepEqual(paste('person', '@Mira'), { type: 'text', text: '@Mira' });
  assert.deepEqual(paste('document', '@Brief'), { type: 'text', text: '@Brief' });

  // Simulate the capability arriving after the editor was created. No network or chip resolver.
  const events = new EventTarget();
  const ready = new Promise<void>(resolve => events.addEventListener('deft-native-mention-capability', () => resolve()));
  t.mock.method(api, 'get', async () => Response.json({ enabled: true }));
  for (const [key, value] of Object.entries({ window: events, localStorage: { getItem: () => 'fixture' } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  nativeMentionsAvailable();
  await ready;
  for (const kind of ['person', 'document']) {
    const chip = paste(kind, '@Label');
    assert.equal(chip.type, 'nativeMention');
    assert.deepEqual({ ...chip.attrs }, { kind, id: 'ref-1' });
  }
});
