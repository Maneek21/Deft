/**
 * Notices a person's client posts to record something they did, never a
 * request to an agent. `note_card` is `/note`'s "Started a document" card
 * (CONN-A4): the document's card posted back where `/note` was typed.
 *
 * The message keeps it as `metadata.notice`, and no agent wakes for it:
 * neither Defty's mention or DM wake, nor its thread follow, nor a BYOA
 * employee's mention or DM dispatch. Nor is it observed: no chat
 * observation is queued for it, when posted or by the backfill, so the
 * passive classifier never reads it. The client sets it; that is safe,
 * because it can only ever take a wake or an observation away, never add one.
 */
export const MESSAGE_NOTICES = ['note_card'] as const;
export type MessageNotice = (typeof MESSAGE_NOTICES)[number];

/** True for a notice no agent wakes for. */
export function isAgentSilentNotice(value: unknown): value is MessageNotice {
  return typeof value === 'string' && (MESSAGE_NOTICES as readonly string[]).includes(value);
}
