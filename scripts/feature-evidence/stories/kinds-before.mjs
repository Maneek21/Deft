import * as scenes from '../two-editors.mjs';

export const title = 'Before: words typed while somebody changes the line go missing';
export const hosted = false;
export const settings = { DEFT_KEEP_REPLACED_TEXT: 'false' };
export const setup = scenes.setup;
export const run = (context) => scenes.run(context, false);
