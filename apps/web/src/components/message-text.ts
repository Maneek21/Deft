/**
 * The text of a message, wherever it is read: a channel, a thread, a channel not joined yet (170).
 *
 * Typed line breaks and spaces are kept. The line breaks between the parts of a formatted answer (`<ul>\n<li>`) are
 * markup, not text: they used to be drawn as empty lines. A list has 8px around it and 2px between its items.
 */
export const MESSAGE_TEXT = [
  'max-w-[75ch] whitespace-pre-wrap break-words text-[14px] leading-[21px]',
  '[&_.message-content:has(p,ul,ol,pre,blockquote,table,h1,h2,h3)]:whitespace-normal',
  '[&_.message-content_:is(p,h1,h2,h3,td,th)]:whitespace-pre-wrap',
  '[&_.message-content_li:not(:has(>:is(p,ul,ol,pre,blockquote)))]:whitespace-pre-wrap',
  '[&_.message-content_:is(ul,ol)]:!my-2 [&_.message-content_li>:is(ul,ol)]:!my-0.5 [&_.message-content_li>p+p]:!block',
  '[&_.message-content>:first-child]:!mt-0 [&_.message-content>:last-child]:!mb-0',
].join(' ');
