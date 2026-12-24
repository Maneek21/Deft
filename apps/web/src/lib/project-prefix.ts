/** A project's name has at most 120 characters and its prefix two to six letters or digits, as the server takes them (POST /api/projects). */
export const PROJECT_NAME_MAX = 120;
export const PREFIX_MIN = 2;
export const PREFIX_MAX = 6;

/** What someone typed or pasted, as a prefix: capitals and digits only, at most six. */
export function projectPrefixFrom(text: string): string {
  return text.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, PREFIX_MAX);
}
