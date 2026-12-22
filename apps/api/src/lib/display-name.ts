/** Compare display names as read. Fold compatibility forms and ignore spaces,
 * invisible formatting characters, variation selectors and the Braille blank. */
export function nameAsRead(name: string): string {
  return name.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}\s\u2800]/gu, '').toLowerCase();
}
