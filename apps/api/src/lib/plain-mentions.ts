// Who a plain "@name" typed in a comment means (169). Nobody is told by
// guess: a name that two people share, or only a piece of a name, means
// nobody.

export type NamedPerson = { id: string; name: string | null; email: string | null };

const WORD = '\\p{L}\\p{M}\\p{N}_';
// An "@" that starts a word: the one inside an email address names nobody.
const MENTION_START = new RegExp(`(?<![${WORD}.\\-])@(?=[${WORD}])`, 'gu');
const TOKEN = new RegExp(`^[${WORD}.\\-]+`, 'u');
/** The name ended here: what follows doesn't carry on the same word. */
const NAME_END = new RegExp(`^(?![${WORD}]|[.\\-][${WORD}])`, 'u');

const plain = (value: string | null) => (value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The people among `people` that the plain "@" names in `text` mean, each
 * once. A name means someone by their id; else by their full name, the
 * longest that fits ("@Sam Lee" is Sam Lee, not Sam); else by one whole word
 * of their name or the first part of their email. Where the answer is more
 * than one person, it means nobody.
 */
export function plainMentionIds(text: string, people: NamedPerson[]): string[] {
  const known = people.map((person) => {
    const name = plain(person.name);
    return { id: person.id, name, words: new Set([...name.split(' '), plain(person.email).split('@')[0]!].filter(Boolean)) };
  });
  const ids = new Set(people.map((person) => person.id));
  const longest = Math.max(0, ...known.map((person) => person.name.length));
  const line = text.normalize('NFC').replace(/\s+/g, ' ');
  const meant = new Set<string>();
  const read = new Set<string>();
  for (const at of line.matchAll(MENTION_START)) {
    // Enough of what follows for the longest name and the character after it, or an id.
    const typed = line.slice(at.index + 1, at.index + 1 + Math.max(longest + 2, 64));
    if (read.has(typed)) continue;
    read.add(typed);
    const token = TOKEN.exec(typed)![0].replace(/[.\-]+$/, '');
    if (typed[token.length] === '/' || /^\d+(?:am|pm)$/i.test(token)) continue;
    if (ids.has(token)) { meant.add(token); continue; }
    const lower = typed.toLowerCase();
    const full = known.filter(({ name }) => name && lower.startsWith(name) && NAME_END.test(lower.slice(name.length)));
    const best = Math.max(0, ...full.map(({ name }) => name.length));
    const candidates = best > 0 ? full.filter(({ name }) => name.length === best) : known.filter(({ words }) => words.has(token.toLowerCase()));
    if (candidates.length === 1) meant.add(candidates[0]!.id);
  }
  return [...meant];
}
