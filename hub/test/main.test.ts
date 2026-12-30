import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agents } from '../src/agents.ts';
import { Connectors } from '../src/connectors.ts';
import { openSqlite } from '../src/db.ts';
import { Tasks } from '../src/tasks.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

const running = new Set<ChildProcess>();
after(() => running.forEach((child) => child.kill('SIGKILL')));

async function start(path: string) {
  const child = spawn(process.execPath, [MAIN], { env: { ...process.env, PORT: '0', RAMAL_DB: path } });
  running.add(child);
  const [line] = await once(child.stdout, 'data');
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(String(line))![0];
  const poll = async (token: string) => {
    const response = await fetch(`${url}/connector/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ contract: 1, instance: 'a'.repeat(32), busy: [], room: 20 }),
    });
    return (await response.json()) as { tasks: { text: string }[] };
  };
  const stop = async () => {
    child.kill('SIGTERM');
    return (await once(child, 'exit'))[0];
  };
  return { poll, stop };
}

test('the hub keeps its tasks across a restart and stops cleanly with a call open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ramal-main-'));
  const path = join(dir, 'ramal.sqlite');
  try {
    const sql = openSqlite(path);
    const agents = new Agents(sql);
    const token = new Connectors(sql).add('laptop');
    agents.add({ id: 'me', description: 'x', capabilities: [] });
    agents.add({ id: 'dev', description: 'x', capabilities: ['receive_tasks'] }, 'laptop');
    agents.allow('me', 'dev');
    agents.setTrust('me', 'dev', true);

    const first = await start(path);
    const open = first.poll(token);
    open.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await first.stop(), 0);

    new Tasks(sql, agents).send('me', { to: 'dev', text: 'Survive' });
    const second = await start(path);
    assert.equal((await second.poll(token)).tasks[0]?.text, 'Survive');
    assert.equal(await second.stop(), 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
