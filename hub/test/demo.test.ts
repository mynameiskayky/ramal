import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { busyPortMessage } from '../src/listen.ts';

const DEMO = fileURLToPath(new URL('../src/demo.ts', import.meta.url));

async function runDemo(port: string) {
  const child = spawn(process.execPath, [DEMO, '--once'], { env: { ...process.env, PORT: port } });
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  return { stdout, stderr, code };
}

test('demo --once shows the exchange and exits', async () => {
  const { stdout, stderr, code } = await runDemo('0');
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  assert.match(stdout, /dev read/);
  assert.match(stdout, /reviewer finished the task/);
  assert.match(stdout, /dev finished the task/);
  assert.ok(!stdout.includes('rml_'), 'tokens are useless after exit, so --once does not print them');
});

test('a busy port is explained in one line', async () => {
  const busy = createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  const { port } = busy.address() as { port: number };
  const { stderr, code } = await runDemo(String(port));
  busy.close();
  assert.equal(code, 1);
  assert.equal(stderr.trim(), `Port ${port} is in use. Run with another one: PORT=${port + 1} npm run demo`);
});

test('the last port suggests the one before it', () => {
  assert.match(busyPortMessage(65_535, 'run demo'), /PORT=65534 /);
});

test('a port that is not a number is explained in one line', async () => {
  const { stderr, code } = await runDemo('abc');
  assert.equal(code, 1);
  assert.equal(stderr.trim(), 'PORT must be a number from 0 to 65535. Example: PORT=8788 npm run demo');
});
