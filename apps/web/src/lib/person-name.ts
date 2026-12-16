// Spaces, controls, joiners and the few letters that are drawn as nothing.
const NOTHING_TO_SEE = /[\s\p{C}\p{Z}\p{M}ᅟᅠ⠀ㅤﾠ]/gu;

/** A person's name as it is written, or words for one with nothing to see or read out in it. */
export const personName = (name: string | null | undefined) => (name && name.replace(NOTHING_TO_SEE, '') ? name : 'Unnamed person');
