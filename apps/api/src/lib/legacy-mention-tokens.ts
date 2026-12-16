export function* legacyMentionTokens(content: string): Generator<{ start: number; separator: number; end: number }> {
  const delimiters = /<@|[|>]/g;
  let start = -1;
  for (let match = delimiters.exec(content); match; match = delimiters.exec(content)) {
    if (match[0] === '<@') {
      if (start === -1) start = match.index;
      continue;
    }
    if (match[0] === '|' && start !== -1 && start + 2 < match.index) {
      const end = content.indexOf('>', delimiters.lastIndex);
      if (end === -1) return;
      delimiters.lastIndex = end + 1;
      if (match.index + 1 < end) yield { start, separator: match.index, end: end + 1 };
    }
    start = -1;
  }
}

export function removeLegacyMentionTokens(content: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const { start, end } of legacyMentionTokens(content)) {
    chunks.push(content.slice(cursor, start));
    cursor = end;
  }
  return cursor === 0 ? content : chunks.join('') + content.slice(cursor);
}

export function hasCanonicalDeftyMention(content: string): boolean {
  // The historical Defty check also allows a raw bracket within the ID.
  for (const { index } of content.matchAll(/\|Defty?>/gi)) {
    if (index < 3) continue;
    const start = content.lastIndexOf('|', index - 1) + 1;
    if (content.slice(start, index - 1).includes('<@')) return true;
  }
  return false;
}
