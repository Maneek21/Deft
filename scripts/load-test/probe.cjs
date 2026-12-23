/**
 * Loaded into the API with `node --require`, so that no product file changes. It measures the process from inside:
 * processor time, memory, event loop delay, and how long a query waits for a free database connection.
 * GET / on the probe port answers with what was measured since the previous GET and starts again.
 */
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const path = require('node:path');

const RESOLUTION_MS = 10;
const delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
delay.enable();

let processor = process.cpuUsage();
let peakRss = 0;
let peakHeap = 0;
let waits = [];

const sample = () => {
  const memory = process.memoryUsage();
  peakRss = Math.max(peakRss, memory.rss);
  peakHeap = Math.max(peakHeap, memory.heapUsed);
};
setInterval(sample, 250).unref();

// Every query and transaction takes its connection through Pool.connect.
const { Pool } = createRequire(path.join(process.cwd(), 'package.json'))('pg');
const connect = Pool.prototype.connect;
Pool.prototype.connect = function timedConnect(callback) {
  const asked = performance.now();
  const got = () => { waits.push(performance.now() - asked); };
  if (typeof callback === 'function') {
    return connect.call(this, (...answer) => { got(); callback(...answer); });
  }
  return connect.call(this).then((client) => { got(); return client; });
};

/** The histogram counts from the timer's own period: what is over it is the delay. */
const overPeriod = (nanoseconds) => Math.max(0, nanoseconds / 1e6 - RESOLUTION_MS);

createServer((_request, response) => {
  sample();
  const used = process.cpuUsage(processor);
  const body = JSON.stringify({
    cpuSeconds: (used.user + used.system) / 1e6,
    peakRssBytes: peakRss,
    peakHeapBytes: peakHeap,
    loopDelayMs: { p50: overPeriod(delay.percentile(50)), p95: overPeriod(delay.percentile(95)), p99: overPeriod(delay.percentile(99)), max: overPeriod(delay.max) },
    connectionWaitsMs: waits.map((wait) => Math.round(wait * 100) / 100),
  });
  processor = process.cpuUsage();
  peakRss = 0;
  peakHeap = 0;
  waits = [];
  delay.reset();
  response.setHeader('Content-Type', 'application/json');
  response.end(body);
}).listen(Number(process.env.LOAD_TEST_PROBE_PORT), '0.0.0.0').unref();
