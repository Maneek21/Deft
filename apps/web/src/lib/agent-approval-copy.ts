/** The end of a reply that names the steps without a card, as the server writes it (apps/api lib/agent-asked-steps.ts). */
const STEPS_NOTE = /(?:^|\n\n)(?=(?:(?:This step is|These steps are) not on a card yet|I may have missed (?:this|these)):\n- )/;
const REVIEW = 'Review the approval card below.';
/** A sentence about the card, or about where else it is listed. */
const POINTS = /queued for your approval|approve or reject|approval card below|you can approve it|\balso (?:mirrored|listed) in (?:Inbox|Notifications)\b/i;
/** A sentence that only says what is on the card. With nothing else in the reply, one line says it all. */
const PROPOSES = /^(?:I can|I will|I['’]ll|I(?:['’]ve| have)? (?:drafted|prepared|proposed)|I set that up)\b(?!.*\b(?:but|not|except|could)\b|.*n['’]t\b)/i;

export function normalizeInlineApprovalCopy(reply: string, hasInlineApproval: boolean) {
  if (!hasInlineApproval) return reply;
  const at = STEPS_NOTE.exec(reply);
  if (!at) return pointAtCard(reply);
  return [pointAtCard(reply.slice(0, at.index)), reply.slice(at.index).trim()].filter(Boolean).join('\n\n');
}

function pointAtCard(content: string) {
  const normalized = content
    .replace(
      /\n?\s*Please check your Inbox under the ["']?Approvals["']? tab to approve or reject this task creation\.?/gi,
      '\n\nReview the approval card below.',
    )
    .replace(
      /\n?\s*You can approve the task creation by checking your Inbox under the ["']?Approvals["']? tab\.[\s\S]*?where you can approve or reject it\.?/gi,
      '\n\nReview the approval card below.',
    )
    .replace(
      /\n?\s*This task will be queued for your approval\. You can approve it for it to be created\.?/gi,
      '\n\nReview the approval card below.',
    )
    .replace(
      /\n?\s*You'll see an Approve\/Reject button here to finalize the task creation\. You can also manage this in your Inbox under the Approvals tab\.?/gi,
      '\n\nReview the approval card below.',
    );

  // Sentences, each with the space before it, so what is left keeps its lines.
  const sentences = normalized.trim().split(/(?<=[.!?])(?=\s)|(?=\n)/);
  const at = sentences.findIndex((sentence) => POINTS.test(sentence));
  if (at < 0) return normalized.replace(/\n{3,}/g, '\n\n').trim();
  const other = (part: string[]) => part.filter((sentence) => !POINTS.test(sentence)).join('').trim();
  const kept = [other(sentences.slice(0, at)), REVIEW, other(sentences.slice(at))];
  if (sentences.every((sentence) => !sentence.trim() || POINTS.test(sentence) || PROPOSES.test(sentence.trim()))) {
    return `${/task/i.test(normalized) ? 'I drafted the task.' : 'I drafted the update.'} ${REVIEW}`;
  }
  return kept.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n');
}

type ApprovalCopyMessage = {
  id: string;
  metadata?: { is_agent_reply?: unknown } | Record<string, unknown> | null;
};

/**
 * Text to show for a chat message, given the pending approvals in its space.
 * Only an agent reply that carries its own inline approval card is rewritten;
 * every other message, including any human message, is shown as written.
 */
export function inlineApprovalDisplayContent(
  message: ApprovalCopyMessage,
  content: string,
  pendingByMessage: Record<string, readonly unknown[]> | null | undefined,
) {
  const isAgentReply = (message.metadata as { is_agent_reply?: unknown } | null | undefined)?.is_agent_reply === true;
  const hasInlineApproval = Boolean(pendingByMessage?.[message.id]?.length);
  return normalizeInlineApprovalCopy(content, isAgentReply && hasInlineApproval);
}
