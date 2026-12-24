import * as scenes from '../two-editors.mjs';

export const title = 'After: words typed while somebody changes the line stay';
export const hosted = false;
export const setup = scenes.setup;
export const run = (context) => scenes.run(context, true);
