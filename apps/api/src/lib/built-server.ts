// Set by src/scripts/build-server.ts in the files it makes; absent everywhere else.
declare const __DEFT_BUILT_SERVER__: true | undefined;

/** True in the built API server (dist/server), which runs without tsx; false when the API runs from its sources. */
export const isBuiltServer = typeof __DEFT_BUILT_SERVER__ !== 'undefined';
