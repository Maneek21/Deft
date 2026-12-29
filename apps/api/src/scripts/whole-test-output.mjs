// Loaded with --import by run-api-tests.ts. --test-force-exit ends a test file's process while its last results may
// still wait in the pipe to the runner, and those tests are then missing from the totals. Written in one go, none wait.
// `_handle` is internal to Node: where it is missing, nothing changes.
if (process.env.NODE_TEST_CONTEXT === 'child-v8') process.stdout._handle?.setBlocking?.(true);
