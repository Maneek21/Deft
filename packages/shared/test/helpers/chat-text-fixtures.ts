export const chatTextSeed = 0x167cafe;
export const chatTextCount = 10_000;

export const chatTextExamples = [
  '',
  'Hello <em>team</em>\r\n<@rory|Rory>',
  '<p title="1 > 0">Ready &amp; waiting.</p>',
  '<span title="1 > 0" data-mention-uuid="casey">@Casey</span>',
  '<span data-mention-uuid="casey>rory">@Casey</span>',
  '<span data-mention-uuid="casey" data-mention-uuid="rory">@Rory</span>',
  '<span data-mention-uuid="">@Casey</span>',
  "<span data-mention-uuid='casey'>@Casey</span>",
  '<span data-mention-uuid=casey>@Casey</span>',
  '<span:note DATA-MENTION-UUID=casey>Casey</span>',
  '<@rory|Rory> <@rory|Different display> <@|Empty ID> <@casey|>',
  '<p><@casey|unfinished',
  '<@chosen|Defty> @deft',
  '<@chosen>team|Deft> @agent',
  '<p title="unfinished <em>text</em>',
  'before <template>hidden <!-- </TeMpLaTe> after',
  'before <style>hidden</stylesheet></style> after',
  '[[deft:person:casey]] [[deft:task:task-1]] <@rory|Rory>',
  '<span data-deft-ref-kind="person" data-deft-ref-id="casey">@Casey</span>',
  '<span DATA-DEFT-REF-KIND="person"><span>@casey</span> @rory</span>',
  '<span data-deft-ref-kind="person" title="1 > 0">@rory</span>',
  '<span data-deft-ref-kind="person">@casey [[deft:person:rory]]',
  '@casey @rory @unknown letters@casey',
  '\x60[[deft:person:hidden]]\x60\r\n@here @all',
];

export function* generatedChatText(): Generator<string> {
  const pieces = [
    ...chatTextExamples,
    'text', ' ', '\r\n', '<', '>', '&', '"', "'", '|', '<p>', '</p>', '<em>', '</em>', '<br/>',
    '<@rory|', '<span', '</span>', ' data-mention-uuid=', 'casey', '<!--', '-->',
    '<template>', '</template>', '&nbsp;', '&amp;lt;', '&#39;', '&#x1f642;',
    '&#1114112;', '&#xD800;', 'İ🙂', '\x60', '@here', '@all',
    '.'.repeat(160), ' '.repeat(125),
  ];
  let state = chatTextSeed;
  const random = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % max;
  };
  for (let i = 0; i < chatTextCount; i += 1) {
    let value = '';
    const count = random(30);
    for (let j = 0; j < count; j += 1) value += pieces[random(pieces.length)]!;
    yield value;
  }
}

/** Markup that is opened again and again and never finished: the slowest text to read. */
export function repeatedOpenings(size: number): string[] {
  return ['<', '<@', '<@rory|', '<span ', '<span data-deft-ref-kind', '<span data-mention-uuid="casey">', '</span>', '[[deft:', '[[deft:person:', '<!--', '&lt;@rory|']
    .map((opening) => opening.repeat(Math.ceil(size / opening.length)).slice(0, size));
}

export function longChatText(size: number): string {
  const line = '<p>Hello @rory <em>team</em> &amp; <@rory|Rory>! <span data-mention-uuid="casey">@Casey</span> &#x1F642;</p>\r\n';
  return line.repeat(Math.floor(size / line.length)).padEnd(size, '!');
}
