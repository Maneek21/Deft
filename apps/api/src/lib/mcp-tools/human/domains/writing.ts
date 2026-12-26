import { z } from 'zod';
import { WRITING_PER_PERSON_A_DAY, WRITING_PER_WORKSPACE_A_DAY, writeForApp, type WritingRefusal } from '../../../connected-writing.js';
import { textResult, type ToolResult } from '../../types.js';
import { type HumanToolContext, type HumanToolDescriptor } from '../shared.js';

const MOST_WISH = 2_000;
const MOST_TEXT = 20_000;
const MOST_BYTES = 30_000;

/** Counted as a person counts them: an emoji is one sign. */
const signs = (most: number) => z.string().refine((value) => value.trim() !== '' && [...value].length <= most);
const questionSchema = z.strictObject({ request: z.uuid(), to: z.string().min(1).max(200), wish: signs(MOST_WISH), text: signs(MOST_TEXT) })
  .refine(({ wish, text }) => Buffer.byteLength(wish) + Buffer.byteLength(text) <= MOST_BYTES);

/** The name of what stood in the way is in `code`, in the text and in `structuredContent`. */
const refused = (refusal: WritingRefusal | { code: 'VALIDATION_ERROR'; error: string }): ToolResult =>
  ({ ...textResult(refusal, true), structuredContent: { ...refusal } });

export async function humanDeftyWrite(args: unknown, ctx: HumanToolContext): Promise<ToolResult> {
  const question = questionSchema.safeParse(args);
  if (!question.success) {
    return refused({ code: 'VALIDATION_ERROR', error: `Send request (a new UUID), to (from defty_writing), wish (1 to ${MOST_WISH} characters) and text (1 to ${MOST_TEXT} characters), with wish and text together at most ${MOST_BYTES} bytes.` });
  }
  const answer = await writeForApp(ctx, question.data);
  return 'text' in answer ? textResult(answer) : refused(answer);
}

export const writingTools: HumanToolDescriptor[] = [
  {
    name: 'defty_write', order: 200, mode: 'write', modeOrder: 200,
    scope: 'ask:defty', scopeOrder: 200,
    handler: humanDeftyWrite,
    schemaOrder: 200,
    schema: () => ({
      name: 'defty_write',
      title: 'Ask Defty to Write',
      description: `Ask Defty once to write something from a text you send along, such as a reply. Only when the person asks for it. The text goes to the AI provider named in defty_writing of platform_context: show that name before they ask. It costs their workspace money, also when it fails: at most ${WRITING_PER_PERSON_A_DAY} times a day for a person and ${WRITING_PER_WORKSPACE_A_DAY} for the workspace, one at a time for a person. Never ask the same question again by yourself, whatever came back or was lost: only the person asks again, with a new request. Returns { text }, or an error with a code. Nothing is saved or sent.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'string', format: 'uuid', description: 'A new UUID for each question. The same one is never asked twice.' },
          to: { type: 'string', maxLength: 200, description: '`to` out of defty_writing, as it came with the name the person was shown.' },
          wish: { type: 'string', minLength: 1, maxLength: MOST_WISH, description: 'What the person wants, in their words.' },
          text: { type: 'string', minLength: 1, maxLength: MOST_TEXT, description: `What Defty is to read. With wish at most ${MOST_BYTES} bytes.` },
        },
        required: ['request', 'to', 'wish', 'text'],
        additionalProperties: false,
      },
    }),
  },
];
