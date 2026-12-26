import { readConfig, type RelayConfig } from './config.ts';
import { createRelay } from './relay.ts';

let config: RelayConfig;
try {
  config = readConfig(process.env);
} catch (error) {
  // These messages name a setting and never hold its value.
  console.error(`The push relay did not start: ${error instanceof Error ? error.message : 'invalid settings'}`);
  process.exit(1);
}

const relay = createRelay(config);
relay.server.listen(config.port, () => {
  console.log(JSON.stringify({ time: new Date().toISOString(), event: 'started', port: config.port, apns: config.apns !== null, fcm: config.fcm !== null }));
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void relay.stop().then(() => {
      console.log(JSON.stringify({ time: new Date().toISOString(), event: 'stopped' }));
      process.exit(0);
    });
  });
}
