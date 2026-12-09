/**
 * "Show message text in alerts": each person's choice whether a chat alert
 * shows the message text or only who wrote and where. It is on for anyone who
 * never chose (the saved preference has no `message_previews` key), and it is
 * offered only while alerts are on and the workspace shows message text at all.
 */
export const MESSAGE_TEXT_LABEL = 'Show message text in alerts';

export function messageTextSetting(
  push: { enabled?: boolean; message_previews?: boolean } | undefined,
  workspacePreviews: boolean,
): { shown: boolean; checked: boolean } {
  return { shown: Boolean(push?.enabled) && workspacePreviews, checked: push?.message_previews !== false };
}
