const invisible = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}\s\u2800]/gu;

/** Compare display names as read. Fold compatibility forms and ignore spaces,
 * invisible formatting characters, variation selectors and the Braille blank. */
export function nameAsRead(name: string): string {
  return name.normalize('NFKC').replace(invisible, '').toLowerCase();
}

const lookalikes = new Map<string, string>();
for (const [latin, variants] of Object.entries({
  a: 'АаΑα', b: 'ВвΒβ', c: 'Сс', d: 'Ԁԁ', e: 'ЕеΕε', f: 'Ϝϝ', g: 'ɡ', h: 'НнΗη',
  i: 'ІіΙι', j: 'Јј', k: 'КкΚκ', l: 'Ӏӏ', m: 'МмΜμ', n: 'Ν', o: 'ОоΟο',
  p: 'РрΡρ', s: 'Ѕѕ', t: 'ТтΤτ', v: 'ν', x: 'ХхΧχ', y: 'УуΥυ', z: 'Ζζ',
})) {
  for (const letter of variants) lookalikes.set(letter, latin);
}

/** Compare proposed agent identities only. Never store this key or use it to address a mention. */
export function agentNameSkeleton(name: string): string {
  return name.normalize('NFKD').replace(invisible, '').replace(/[\p{M}\p{P}]/gu, '')
    .replace(/\P{ASCII}/gu, letter => lookalikes.get(letter) ?? letter).toLowerCase();
}
