import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agents } from '../src/agents.ts';
import { Connectors } from '../src/connectors.ts';
import { openSqlite } from '../src/db.ts';
import { Owner } from '../src/owner.ts';
import { Tasks } from '../src/tasks.ts';

const ADMIN = fileURLToPath(new URL('../src/admin.ts', import.meta.url));

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ramal-admin-'));
  path = join(dir, 'ramal.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true }));

function admin(...args: string[]) {
  const { stdout, stderr, status } = spawnSync(process.execPath, [ADMIN, ...args], {
    env: { ...process.env, RAMAL_DB: path },
    encoding: 'utf8',
  });
  return { stdout, stderr, status };
}

test('creates a connector and agents that an open hub sees at once', () => {
  const sql = openSqlite(path);
  const agents = new Agents(sql);
  const connectors = new Connectors(sql);

  const connector = admin('connector', 'add', 'laptop');
  assert.match(connector.stdout, /^rmc_[\w-]{43}\n$/);
  assert.equal(connectors.authenticate(connector.stdout.trim()), 'laptop');

  const dev = admin('agent', 'add', 'dev', '--description', 'Writes code', '--receives', '--shares', '--connector', 'laptop');
  assert.match(dev.stdout, /^rml_[\w-]{43}\n$/);
  assert.deepEqual(agents.authenticate(dev.stdout.trim()), {
    id: 'dev',
    description: 'Writes code',
    capabilities: ['receive_tasks', 'share_sessions'],
  });
  assert.deepEqual(connectors.agentsOf('laptop'), ['dev']);

  admin('agent', 'add', 'claude-code', '--description', 'Me');
  admin('allow', 'claude-code', 'dev', '--both');
  assert.deepEqual(agents.visibleTo('claude-code').map((a) => a.id), ['dev']);
  assert.deepEqual(agents.visibleTo('dev').map((a) => a.id), ['claude-code']);
  admin('deny', 'dev', 'claude-code');
  assert.deepEqual(agents.visibleTo('dev'), []);
});

test('renew and revoke end the old token', () => {
  const old = admin('agent', 'add', 'dev', '--description', 'x').stdout.trim();
  const fresh = admin('agent', 'renew', 'dev').stdout.trim();
  const agents = new Agents(openSqlite(path));
  assert.equal(agents.authenticate(old), null);
  assert.equal(agents.authenticate(fresh)?.id, 'dev');
  assert.equal(admin('agent', 'revoke', 'dev').status, 0);
  assert.equal(agents.authenticate(fresh), null);
});

test('list shows everything except secrets, and the file is private', () => {
  const tokens = [admin('connector', 'add', 'laptop').stdout, admin('agent', 'add', 'dev', '--description', 'Writes code', '--connector', 'laptop').stdout];
  const { stdout } = admin('list');
  assert.match(stdout, /dev {2}Writes code/);
  assert.match(stdout, /laptop/);
  assert.doesNotMatch(stdout, /rm[lc]_|[0-9a-f]{64}/);
  const file = readFileSync(path, 'latin1');
  for (const token of tokens) assert.ok(!file.includes(token.trim()));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('mistakes are one clear message on stderr and exit code 1', () => {
  admin('agent', 'add', 'dev', '--description', 'x');
  const cases: [string[], RegExp][] = [
    [['agent', 'add', 'dev', '--description', 'x'], /already exists/],
    [['agent', 'add', 'Dev', '--description', 'x'], /lowercase/],
    [['agent', 'add', 'other'], /--description/],
    [['agent', 'add', 'other', '--description', 'x', '--connector', 'nope'], /connector add nope/],
    [['agent', 'revoke', 'ghost'], /no agent "ghost"/],
    [['connector', 'revoke', 'ghost'], /no connector "ghost"/],
    [['allow', 'dev', 'ghost'], /no agent "ghost"/],
    [['deny', 'dev', 'ghost'], /nothing changed/],
    [['agent', 'add', 'other', '--descripton', 'x'], /descripton/],
    [[], /Usage/],
    [['agent', 'add', 'a1', 'a2', 'a3', '--description', 'x'], /Usage/],
  ];
  for (const [args, expected] of cases) {
    const { stdout, stderr, status } = admin(...args);
    assert.deepEqual([stdout, status], ['', 1], args.join(' '));
    assert.match(stderr, expected);
    assert.doesNotMatch(stderr, /^\s+at /m, args.join(' '));
  }
});

test('losing access cancels what is waiting, and says what is already running', () => {
  for (const id of ['me', 'dev', 'ops']) admin('agent', 'add', id, '--description', 'x', '--receives');
  for (const to of ['dev', 'ops']) admin('allow', 'me', to, '--both');
  admin('trust', 'me', 'dev', '--both');
  const sql = openSqlite(path);
  const tasks = new Tasks(sql, new Agents(sql));
  const send = (from: string, to: string, text: string) => tasks.send(from, { to, text }).task.id;
  const status = (id: string) => tasks.get('me', id).status;
  const running = send('me', 'dev', 'running');
  tasks.update('dev', running, { action: 'accept' });
  const [toDev, toOps, fromDev] = [send('me', 'dev', 'a'), send('me', 'ops', 'b'), send('dev', 'me', 'c')];

  const denied = admin('deny', 'me', 'dev');
  assert.match(denied.stdout, /cancelled: 1\.\n.*already started: 1\. They were NOT stopped/);
  assert.deepEqual([toDev, toOps, fromDev, running].map(status), ['failed', 'awaiting_approval', 'pending', 'in_progress']);
  assert.match(tasks.get('me', toDev).result!, /^cancelled: .*Nothing was done/);
  assert.throws(() => tasks.update('dev', toDev, { action: 'accept' }), /invalid_transition/);

  admin('agent', 'revoke', 'me');
  assert.deepEqual([toOps, fromDev].map(status), ['failed', 'pending']);
});

test('the command waits while the hub is writing', async () => {
  admin('list');
  const sql = openSqlite(path);
  sql.run('BEGIN IMMEDIATE');
  const command = spawn(process.execPath, [ADMIN, 'connector', 'add', 'laptop'], { env: { ...process.env, RAMAL_DB: path } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(command.exitCode, null, 'still waiting');
  sql.run('COMMIT');
  assert.equal((await once(command, 'exit'))[0], 0);
});

test('trust, untrust and the sign-in code', () => {
  for (const id of ['me', 'dev']) admin('agent', 'add', id, '--description', 'x');
  assert.match(admin('trust', 'me', 'dev').stderr, /cannot reach "dev".*First: allow me dev/);
  admin('allow', 'me', 'dev');
  assert.match(admin('list').stdout, /me -> dev {2}\(each task waits for your approval\)/);
  assert.equal(admin('trust', 'me', 'dev').status, 0);
  assert.match(admin('list').stdout, /me -> dev {2}\(trusted: no approval\)/);
  assert.equal(admin('trust', 'me', 'dev', '--both').status, 1);
  admin('untrust', 'me', 'dev');
  assert.match(admin('list').stdout, /each task waits/);

  const code = admin('login').stdout;
  assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}\n$/);
  const owner = new Owner(openSqlite(path));
  assert.equal(owner.isSignedIn(owner.signIn(code)!), true);
  assert.ok(!readFileSync(path, 'latin1').includes(code.trim().replaceAll('-', '')));
});
