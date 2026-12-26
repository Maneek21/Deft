/**
 * AI slash actions. Each command hits POST /api/ai/transform with a chosen
 * action and the editor's text; the answer goes in where the slash was typed,
 * and nothing that was there is removed.
 */
import type { Editor, JSONContent } from '@tiptap/core';
import type { Transaction } from '@tiptap/pm/state';
import { Briefcase, Expand, Languages, Smile, Sparkles } from 'lucide-react';
import { api } from '@/lib/api';
import { slashRegistry, type SlashCommand, type SlashCommandContext } from './commands';

const DOC_SURFACES: SlashCommand['surfaces'] = ['note', 'task', 'canvas'];

/** The most characters the server takes (apps/api/src/routes/ai-transform.ts). */
export const AI_TEXT_LIMIT = 20_000;

const say = (message: string) => window.dispatchEvent(new CustomEvent('deft:ai-toast', { detail: { kind: 'error', message } }));

/** Plain text as paragraphs: an empty line starts a new one, a single line break stays one. */
function paragraphs(text: string): JSONContent[] {
  return text.replace(/\r\n?/g, '\n').trim().split(/\n[^\S\n]*\n\s*/).map((part) => ({
    type: 'paragraph',
    content: part.split('\n').flatMap((line, index) => [
      ...(index > 0 ? [{ type: 'hardBreak' }] : []),
      ...(line ? [{ type: 'text', text: line }] : []),
    ]),
  }));
}

/** Puts the text in place of the empty line at `pos`, else after the block there: a sentence is never split. */
export function insertAiText(editor: Editor, pos: number, text: string): boolean {
  const $pos = editor.state.doc.resolve(pos);
  const content = paragraphs(text);
  const type = editor.schema.nodes.paragraph!;
  if ($pos.depth > 0 && $pos.parent.type === type && $pos.parent.content.size === 0) {
    return editor.chain().focus().insertContentAt({ from: $pos.before(), to: $pos.after() }, content).run();
  }
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const index = $pos.indexAfter(depth - 1);
    if ($pos.node(depth - 1).canReplaceWith(index, index, type)) return editor.chain().focus().insertContentAt($pos.after(depth), content).run();
  }
  return editor.chain().focus().insertContentAt(editor.state.doc.content.size, content).run();
}

async function runTransform(
  ctx: SlashCommandContext,
  action: 'summarize' | 'translate' | 'tone-formal' | 'tone-casual' | 'expand',
  loadingMessage: string,
  extra?: { target?: string },
): Promise<void> {
  const { editor, range } = ctx;

  // Remove the slash query first
  editor.chain().focus().deleteRange(range).run();

  const text = editor.getText();
  if (!text.trim()) return;
  if (text.length > AI_TEXT_LIMIT) {
    say(`This text is too long for AI: it has ${text.length.toLocaleString('en-US')} characters, and at most ${AI_TEXT_LIMIT.toLocaleString('en-US')} can be sent. Nothing was sent or changed.`);
    return;
  }

  // The place the slash was typed, followed through every change made while the AI writes. Null once it was deleted.
  let place: number | null = editor.state.selection.from;
  const follow = ({ transaction }: { transaction: Transaction }) => {
    if (place === null || !transaction.docChanged) return;
    const moved = transaction.mapping.mapResult(place);
    place = moved.deletedAcross ? null : moved.pos;
  };
  editor.on('transaction', follow);
  window.dispatchEvent(new CustomEvent('deft:ai-loading', { detail: { message: loadingMessage } }));

  try {
    const res = await api.post('/api/ai/transform', { action, text, ...(extra || {}) });
    const data = await res.json();
    if (!res.ok) {
      say(data.error || 'AI failed');
      return;
    }
    if (typeof data.output !== 'string' || !data.output.trim()) {
      say('The AI gave no text. Please try again.');
      return;
    }
    if (editor.isDestroyed || !editor.isEditable || place === null) {
      say('The place for this text is gone, so nothing was added. Please try again.');
      return;
    }
    insertAiText(editor, place, data.output);
  } catch {
    say('Network error');
  } finally {
    editor.off('transaction', follow);
    window.dispatchEvent(new CustomEvent('deft:ai-loading-done'));
  }
}

const aiCommands: SlashCommand[] = [
  {
    id: 'ai-summarize',
    group: 'ai',
    label: 'Summarize',
    description: 'Add a summary of the whole text here',
    keywords: ['tldr', 'summary'],
    surfaces: DOC_SURFACES,
    icon: Sparkles,
    run: (ctx) => runTransform(ctx, 'summarize', 'Summarizing…'),
  },
  {
    id: 'ai-translate',
    group: 'ai',
    label: 'Translate to English',
    description: 'Add an English translation of the whole text here',
    keywords: ['translate', 'en'],
    surfaces: DOC_SURFACES,
    icon: Languages,
    run: (ctx) => runTransform(ctx, 'translate', 'Translating…', { target: 'English' }),
  },
  {
    id: 'ai-tone-formal',
    group: 'ai',
    label: 'Make it formal',
    description: 'Rewrite in a formal tone',
    keywords: ['professional', 'formal'],
    surfaces: DOC_SURFACES,
    icon: Briefcase,
    run: (ctx) => runTransform(ctx, 'tone-formal', 'Adjusting tone…'),
  },
  {
    id: 'ai-tone-casual',
    group: 'ai',
    label: 'Make it casual',
    description: 'Rewrite in a casual tone',
    keywords: ['informal', 'casual'],
    surfaces: DOC_SURFACES,
    icon: Smile,
    run: (ctx) => runTransform(ctx, 'tone-casual', 'Adjusting tone…'),
  },
  {
    id: 'ai-expand',
    group: 'ai',
    label: 'Expand',
    description: 'Add detail and supporting points',
    keywords: ['elaborate', 'longer'],
    surfaces: DOC_SURFACES,
    icon: Expand,
    run: (ctx) => runTransform(ctx, 'expand', 'Expanding…'),
  },
];

let registered = false;
export function registerAICommands() {
  if (registered) return;
  for (const cmd of aiCommands) slashRegistry.register(cmd);
  registered = true;
}
