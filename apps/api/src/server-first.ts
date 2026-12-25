// What has to be in place before any package loads. In the built server it is
// a file of its own, which runs first (scripts/build-server.ts).
import './lib/built-server-traces.js';
export { setFatalErrorReporter } from './lib/content-free-process-errors.js';
