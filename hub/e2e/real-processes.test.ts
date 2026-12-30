import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const HERE = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const HERMES_KEY = 'fake-hermes-key-1234';
const SESSION_TEXT = 'Two tabs renew the token at the same time.';
const LONG_ID = `s3-${'x'.repeat(150)}`;
const TASK_TEXT = 'Fix the login loop (ACME-482).';
const COMMAND = 'rm -rf ./acme-cache';

let dir: string;
let ramal: string;
let port = '0';
let hub: ChildProcess;
let connector: ChildProcess;
let hermes: Server;
let env: Record<string, string>;
let tokens: { laptop: string; me: string };
let logs = '';

// A stand-in for Hermes: one session, and runs that stop at a command until it is answered, then end when `finished` says so.
const runs = new Map<string, { id: string; input: string }>();
let finished = false;
let stopped = false;
const answers: unknown[] = [];

function startHermes(): Promise<string> {
  hermes = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url!, 'http://x');
    const send = (status: number, value: unknown) => response.writeHead(status).end(JSON.stringify(value));
    if (request.headers.authorization !== `Bearer ${HERMES_KEY}`) return send(401, {});
    const path = url.pathname.replace('/p/dev', '');
    const session = { id: 's1', title: 'Login loop', started_at: 1_000, last_active: 2_000, message_count: 1 };
    if (path === '/v1/capabilities') {
      const features = { run_submission: true, session_resources: true, runs_idempotency: { supported: true } };
      return send(200, { features });
    }
    if (path === '/api/sessions') return send(200, { data: [session, { ...session, id: 's2', title: 'Private' }, { ...session, id: LONG_ID, last_active: 3_000 }, { ...session, id: 's0', last_active: 4_000 }], has_more: false });
    if (path === '/api/sessions/s1') return send(200, { session });
    if (path === '/api/sessions/s1/messages') {
      const data = [{ role: 'assistant', content: SESSION_TEXT, timestamp: 2_000 }];
      return send(200, { data, pagination: { has_more: false, next_cursor: null } });
    }
    if (path === '/v1/runs') {
      const key = String(request.headers['idempotency-key']);
      if (!runs.has(key)) runs.set(key, { id: `run_${runs.size + 1}`, input: JSON.parse(body).input });
      return send(202, { run_id: runs.get(key)!.id });
    }
    if (path.endsWith('/approval')) {
      answers.push(JSON.parse(body));
      stopped = false;
      return send(200, {});
    }
    if (path.startsWith('/v1/runs/') && stopped) {
      const prompt = { kind: 'approval', prompt_id: 'p1', execution_generation: 1, command: COMMAND, description: 'delete', remaining_s: 300.5 };
      return send(200, { status: 'waiting_for_approval', pending_controls: [prompt] });
    }
    if (path.startsWith('/v1/runs/')) {
      return send(200, finished ? { status: 'completed', output: 'Fixed.' } : { status: 'running' });
    }
    return send(404, {});
  });
  hermes.listen(0, '127.0.0.1');
  return once(hermes, 'listening').then(() => `http://127.0.0.1:${(hermes.address() as AddressInfo).port}`);
}

const admin = (...args: string[]) =>
  execFileSync(process.execPath, [HERE('../src/admin.ts'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8' }).trim();

function run(command: string, args: string[], extra = {}): ChildProcess {
  const child = spawn(command, args, { env: { ...process.env, ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout!.on('data', (data) => (logs += data));
  child.stderr!.on('data', (data) => (logs += data));
  return child;
}

async function startHub(): Promise<void> {
  env.PORT = port;
  hub = run(process.execPath, [HERE('../src/main.ts')]);
  const [line] = await once(hub.stdout!, 'data');
  port = /:(\d+),/.exec(String(line))![1]!;
}

async function startConnector(): Promise<void> {
  const from = logs.length;
  connector = run(ramal, ['connect']);
  await until('the connector to connect', () => logs.slice(from).includes('connected as "laptop"'));
}

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) if (await check()) return;
  assert.fail(`waited too long for ${what}\n${logs}`);
}

async function call(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: 'e2e', version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.me}` } },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    return result.isError ? { error: (result.content as { text: string }[])[0]!.text } : (result.structuredContent as any);
  } finally {
    await client.close();
  }
}

/** What the owner does in the browser: open the page, read it, and press a button of the one open request. */
async function onPage(kind: 'task' | 'command', shows: string, choice: 'approve' | 'deny'): Promise<void> {
  const url = `http://127.0.0.1:${port}`;
  const post = (path: string, form: Record<string, string>, session = '') =>
    fetch(url + path, { method: 'POST', headers: { origin: url, 'x-ramal-owner': session }, body: new URLSearchParams(form) });
  const { session } = (await (await post('/login', { code: admin('login') })).json()) as { session: string };
  let page = '';
  const look = async () => {
    const response = await fetch(`${url}/state`, { headers: { 'x-ramal-owner': session } });
    page = ((await response.json()) as { html: string }).html;
    return page.includes(shows);
  };
  await until(`"${shows}" on the page`, look);
  const id = new RegExp(`data-kind="${kind}" data-id="([^"]+)"`).exec(page)![1]!;
  assert.equal((await post('/decide', { kind, id, choice }, session)).status, 200);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ramal-e2e-'));
  ramal = join(dir, 'ramal');
  execFileSync('go', ['build', '-o', ramal, '.'], { cwd: HERE('../../connector') });
  const config = join(dir, 'connector.json');
  env = { RAMAL_DB: join(dir, 'ramal.sqlite'), RAMAL_CONFIG: config, HOME: dir, RAMAL_TEST_KEY: HERMES_KEY };
  const address = await startHermes();
  const laptop = admin('connector', 'add', 'laptop');
  const me = admin('agent', 'add', 'claude-code', '--description', 'Me');
  admin('agent', 'add', 'dev', '--description', 'Writes code', '--receives', '--shares', '--connector', 'laptop');
  admin('allow', 'claude-code', 'dev');
  tokens = { laptop, me };
  await startHub();
  env.RAMAL_CONNECTOR_TOKEN = laptop;
  env.RAMAL_TOKEN = me;
  env.RAMAL_HUB = `http://127.0.0.1:${port}`;
  const agent = {
    hermes: address,
    profile: 'dev',
    key_env: 'RAMAL_TEST_KEY',
    tasks_from: ['claude-code'],
    sessions_to: ['claude-code'],
    shared_sessions: ['s1', LONG_ID],
  };
  writeFileSync(config, JSON.stringify({ hub: env.RAMAL_HUB, agents: { dev: agent } }));
  await startConnector();
});

after(() => {
  hub?.kill();
  connector?.kill();
  hermes?.close();
  hermes?.closeAllConnections();
  rmSync(dir, { recursive: true });
});

test('read a session, but only the shared ones, page by page', async () => {
  const first = await call('ramal_list_sessions', { agent_id: 'dev', limit: 1 });
  const second = await call('ramal_list_sessions', { agent_id: 'dev', limit: 1, cursor: first.next_cursor });
  assert.deepEqual([first.sessions[0].id, second.sessions[0].id, second.next_cursor], [LONG_ID, 's1', null]);
  const page = await call('ramal_read_session', { agent_id: 'dev', session_id: 's1' });
  assert.equal(page.messages[0].text, SESSION_TEXT);
  assert.match((await call('ramal_read_session', { agent_id: 'dev', session_id: 's2' })).error, /^session_not_found/);
});

test('a task survives a killed connector and a restarted hub, runs once, and wakes the sender', async () => {
  const { task_id, status, approve_at } = await call('ramal_send_task', { to: 'dev', text: TASK_TEXT });
  assert.deepEqual([status, approve_at], ['awaiting_approval', `http://127.0.0.1:${port}/`]);
  await sleep(500);
  assert.equal(runs.size, 0, 'nothing starts before the owner says so');
  stopped = true;
  await onPage('task', TASK_TEXT, 'approve');
  await until('the run to start', () => runs.size === 1);
  await onPage('command', COMMAND, 'approve');
  await until('the answer to reach Hermes', () => answers.length === 1);
  assert.deepEqual(answers, [{ request_id: 'p1', execution_generation: 1, choice: 'once' }]);

  connector.kill('SIGKILL');
  await once(connector, 'exit');
  await until('the hub to notice', async () => /^agent_offline/.test((await call('ramal_list_sessions', { agent_id: 'dev' })).error ?? ''));
  hub.kill('SIGTERM');
  await once(hub, 'exit');
  await startHub();
  await startConnector();

  const waiting = run(ramal, ['wait']);
  waiting.stdin!.end('{"session_id":"e2e"}');
  let said = '';
  waiting.stderr!.on('data', (data) => (said += data));
  await sleep(300);
  assert.equal(waiting.exitCode, null, 'nothing new yet');
  finished = true;
  assert.equal((await once(waiting, 'exit'))[0], 2);
  assert.equal(said, 'Ramal: tasks you sent that finished: 1. Call ramal_check_inbox to see them.\n');

  const task = await call('ramal_get_task', { task_id });
  assert.deepEqual([task.status, task.result], ['done', 'Fixed.']);
  assert.equal(runs.size, 1);
  assert.match([...runs.values()][0]!.input, /ACME-482/);
});

test('a second connector with the same token stays out', async () => {
  const twin = run(ramal, ['connect']);
  assert.equal((await once(twin, 'exit'))[0], 1);
  assert.match(logs, /already running on this computer/);
  const other = run(ramal, ['connect'], { HOME: mkdtempSync(join(dir, 'other-')) });
  await until('the refusal', () => /another computer is connected with this token/.test(logs));
  other.kill();
  assert.equal((await call('ramal_list_sessions', { agent_id: 'dev' })).sessions.length, 2);
});

test('the wait ends when the program that started it closes', async () => {
  const shell = spawn('/bin/sh', ['-c', `"${ramal}" wait < /dev/null > /dev/null 2>&1 & echo $!; sleep 0.5`], {
    env: { ...process.env, ...env },
  });
  const pid = Number(String((await once(shell.stdout, 'data'))[0]));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  assert.ok(alive());
  await once(shell, 'exit');
  await until('the wait to end', () => !alive());
});

test('no session text on the hub disk, no secret or task text in the logs', () => {
  const disk = ['', '-wal'].map((suffix) => readFileSync(env.RAMAL_DB + suffix, 'latin1')).join('');
  assert.ok(disk.includes(TASK_TEXT), 'the search looks at the right file');
  assert.ok(!disk.includes(SESSION_TEXT) && !disk.includes(COMMAND));
  for (const secret of [tokens.laptop, tokens.me, HERMES_KEY]) {
    assert.ok(!logs.includes(secret));
    assert.ok(!disk.includes(secret));
  }
  assert.ok(!logs.includes(TASK_TEXT) && !logs.includes(SESSION_TEXT) && !logs.includes(COMMAND));
});
