import { stripHtml } from './strip-html';

/**
 * The meeting prep brief as plain text, line by line (DOCS-UI polish2 D4): its chat lines go through chat's plain-text
 * formatter (stripHtml), so a mention "<@id|name>" reads "@name" and tags are stripped. The brief's own "**heading**"
 * and "- " markers stay for AutomationText. Nothing is drawn as HTML. Its own module, with no API client, so the
 * calendar's day list can use it without pulling one in.
 */
export function meetingPrepText(text: string): string {
  return text.split('\n').map((line) => stripHtml(line)).join('\n');
}
