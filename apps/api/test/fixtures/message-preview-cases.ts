/**
 * Chat messages for the plain-text preview (lib/message-preview-text.ts): the
 * push alert's own cases and the Home → Unread cases, each with the name the
 * reader is told for its mentions (null: none). The push alerts' output for
 * each was recorded before Home's preview moved onto the shared helper
 * (message-preview-push-recorded.json), and must not change.
 */
const ids = Array.from({ length: 9 }, (_, n) => `3f2a9c1e-0000-4000-8000-00000000000${n + 1}`);
const id = ids[0]!;
const chip = (of: string) => `<span data-deft-ref-kind="person" data-deft-ref-id="${of}">@Person</span>`;
const token = `[[deft:person:${id}]]`;
const chips = ids.map(chip).join(' ');
const TYPED_HTML = 'use &lt;br&gt;, ask &lt;Ann&gt; &amp; AT&amp;T &amp;lt;x&amp;gt;';
const cjk = '今日の会議では来月の発売計画について話し合いました。担当者は金曜日までに資料をまとめてください。'.repeat(3);

export type PreviewCase = { name: string; content: string; label: string | null };

export const PREVIEW_CASES: PreviewCase[] = [
  // The push alert's own cases (test/web-push-policy.test.ts).
  { name: 'typed text read once', content: `<p>${chip(id)} ${TYPED_HTML}</p>`, label: '<Sam>' },
  { name: 'many mentions, flags', content: `<p>${chips} ${'🇫🇷'.repeat(40)}</p>`, label: 'Ann' },
  { name: 'many mentions, joined emoji', content: `<p>${chips} ${'👨‍👩‍👧'.repeat(20)}</p>`, label: 'Ann' },
  { name: 'many mentions, keycaps', content: `<p>${chips} x${'1️⃣'.repeat(60)}</p>`, label: 'Ann' },
  { name: 'a chip', content: `<p>Hi ${chip(id)} the numbers are in.</p>`, label: 'Sam' },
  { name: 'a token', content: `${token} the numbers are in.`, label: 'Sam' },
  { name: 'an older mention', content: `<@${id}|Sam> ping`, label: 'Sam' },
  { name: 'only a mention', content: `@${token}`, label: 'Sam' },
  { name: 'a name at the cut', content: `<p>${'x'.repeat(97)} ${chip(id)} tail tail tail</p>`, label: 'Sam' },
  { name: 'half a name at the cut', content: `<p>${'x'.repeat(85)} ${chip(id)} tail tail tail</p>`, label: 'Alexandra Smithson' },
  { name: 'HTML read once', content: '<p>if x&lt;y and z&gt;w then use &amp;lt;br&amp;gt;</p>', label: null },
  { name: 'a name shown as it is', content: `<p>Hi ${chip(id)} please</p>`, label: '<Ann>' },
  { name: 'Markdown out before names', content: `<p>Hi ${chip(id)} please</p>`, label: '__' },
  { name: 'a flag at the cut', content: `${'c'.repeat(98)}🇺🇸 tail`, label: null },
  // Home → Unread: text a person typed stays whole.
  { name: '<3', content: 'See you soon <3', label: null },
  { name: '<3 in HTML', content: '<p>See you soon &lt;3</p>', label: null },
  { name: 'Q&A', content: 'Notes from the Q&A', label: null },
  { name: 'R&D', content: 'Budget for R&D', label: null },
  { name: 'AT&T', content: 'ping AT&T', label: null },
  { name: 'P&L', content: '<p>The P&amp;L</p>', label: null },
  { name: 'a<b', content: 'true when a<b', label: null },
  { name: 'Q&A cut', content: `${'Q&A '.repeat(40)}end`, label: null },
  { name: 'AT&T cut', content: `${'AT&T '.repeat(30)}end`, label: null },
  { name: 'a<b cut', content: `${'a<b '.repeat(40)}end`, label: null },
  { name: 'CJK cut mid-way', content: `<p>${cjk}</p>`, label: null },
  { name: 'joined emoji at the cut', content: `${'w'.repeat(78)}👨‍👩‍👧 and more words after it`, label: null },
  { name: 'skin tone at the cut', content: `${'w'.repeat(78)}👍🏽 and more words after it`, label: null },
  { name: 'joined emoji at the push cut', content: `${'w'.repeat(98)}👨‍👩‍👧 and more`, label: null },
  { name: 'skin tone at the push cut', content: `${'w'.repeat(98)}👍🏽 and more`, label: null },
  // Home → Unread: markup a raw cut at 80 characters would have split.
  { name: 'inside a closing tag', content: `<p>${'Short note about the launch plan. '.repeat(2)}ok</p><p>Second paragraph follows here</p>`, label: null },
  { name: 'inside an opening tag with a quoted >', content: `<p>Ready <a title="2 > 1 and more" href="https://example.test/${'x'.repeat(60)}">Doc</a> now</p>`, label: null },
  { name: 'inside an older mention', content: `Thanks for the notes, can you check with <@${id}|Kai Lund> before Friday please`, label: null },
  { name: 'inside a token', content: `${'Please read this and reply soon. '.repeat(2)}${token} thanks`, label: 'Sam' },
  { name: 'inside a Markdown link', content: `Here is the [proposal](https://example.test/docs/${'p'.repeat(40)}) for review, ${'more words '.repeat(5)}`, label: null },
  { name: 'inside bold', content: `Heads up: **${'this part matters a great deal '.repeat(4)}** ok`, label: null },
  { name: 'entities decode', content: '<p>Fish &amp; chips &quot;today&quot; &#8212; &lt;soon&gt;</p>', label: null },
  { name: 'a long cut with an ellipsis', content: 'f'.repeat(150), label: null },
  { name: 'exactly the limit', content: 'g'.repeat(80), label: null },
  { name: 'exactly the push limit', content: 'g'.repeat(100), label: null },
];
