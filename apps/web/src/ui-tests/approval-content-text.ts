// The blocks of an approval as the lines a person reads, for tests that ask
// what a card says rather than how it looks.
import type { AgentAction } from '../components/agent-action-card';
import { approvalContent, type ReviewBlock } from '../lib/approval-content';

export function blocksText(blocks: ReviewBlock[]): string {
  return blocks.map((block) => {
    // A connected tool's field has its own name, and words beside it where they help.
    const name = block.kind === 'rows' ? block.label : [block.code, block.label].filter(Boolean).join(' ');
    if (block.kind === 'text') {
      const text = block.before === undefined ? block.text : `${block.before}\n->\n${block.text}`;
      return name ? `${name}:\n${text}` : text;
    }
    if (block.kind === 'field') return `${name}: ${block.before === undefined ? '' : `${block.before} -> `}${block.value}`;
    return [`${block.label}:`, ...block.rows.map((row, index) =>
      `${index + 1}. ${[row.title, ...row.cells.map((cell) => `${cell.label}: ${cell.value}`)].filter(Boolean).join(', ')}`)].join('\n');
  }).join('\n\n');
}

export const contentText = (action: string, params: Record<string, unknown>, extra: Partial<AgentAction> = {}) =>
  blocksText(approvalContent({ id: 'a', action, params, ...extra }).blocks);
