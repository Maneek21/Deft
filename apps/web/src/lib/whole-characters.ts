const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** The first `count` characters of `text` as a reader sees them: a flag, or a person with a laptop, is one. */
export function firstWholeCharacters(text: string, count: number): string {
  const characters = graphemes ? Array.from(graphemes.segment(text), (part) => part.segment) : Array.from(text);
  return characters.slice(0, count).join('');
}
