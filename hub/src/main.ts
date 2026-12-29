import { databasePath, openDatabase } from './admin.ts';
import { listen, onPort } from './listen.ts';
import { createHub } from './server.ts';

const running = await onPort('start', (port) => listen(createHub({ sql: openDatabase() }), port));

if (running) {
  console.log(`Ramal hub at ${running.url}, data in ${databasePath()}. Press Ctrl+C to stop it.`);
  const stop = () => void running.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
