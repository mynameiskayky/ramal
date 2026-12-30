import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { Agents } from '../src/agents.ts';
import { Connectors } from '../src/connectors.ts';
import { openSqlite, type Sql } from '../src/db.ts';
import { Tasks } from '../src/tasks.ts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HOME = 'a'.repeat(32);

let sql: Sql;
let agents: Agents;
let tasks: Tasks;
let now: number;
let changes: number;

function start(path = ':memory:') {
  now = 1_800_000_000_000;
  changes = 0;
  sql = openSqlite(path);
  agents = new Agents(sql);
  new Connectors(sql).add('laptop');
  agents.add({ id: 'me', description: 'x', capabilities: ['receive_tasks'] });
  agents.add({ id: 'dev', description: 'x', capabilities: ['receive_tasks'] }, 'laptop');
  agents.add({ id: 'ops', description: 'x', capabilities: ['receive_tasks'] });
  for (const [from, to] of [['me', 'dev'], ['dev', 'me'], ['me', 'ops']] as const) agents.allow(from, to);
  tasks = new Tasks(sql, agents, () => now, () => (changes += 1));
}

beforeEach(() => start());

const send = (text = 'Fix it', extra: { idempotency_key?: string; reply_to?: string } = {}) =>
  tasks.send('me', { to: 'dev', text, ...extra }).task;
const forDev = () => tasks.forConnector('laptop', HOME, [], 20).map((task) => task.id);

test('a new task waits, and its receiver cannot tell that it exists', () => {
  const { id, status } = send();
  assert.equal(status, 'awaiting_approval');
  assert.equal(tasks.get('me', id).status, 'awaiting_approval');
  assert.deepEqual(tasks.awaitingApproval().map((task) => task.id), [id]);

  const words = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    return 'no error';
  };
  const missing = words(() => tasks.get('dev', 'nope'));
  assert.match(missing, /^task_not_found/);
  const tries: ((id: string) => unknown)[] = [
    (task) => tasks.get('dev', task),
    (task) => tasks.update('dev', task, { action: 'accept' }),
    (task) => tasks.send('dev', { to: 'me', text: 'hi', reply_to: task }),
  ];
  for (const attempt of tries) assert.equal(words(() => attempt(id)).replaceAll(id, 'nope'), missing);
  assert.deepEqual(tasks.inbox('dev', 20).to_do, []);
  assert.equal(tasks.takeNews('dev'), undefined);
  assert.deepEqual(forDev(), []);
  assert.throws(() => tasks.updateAsConnector('laptop', HOME, id, { action: 'accept' }), /invalid_transition/);
});

test('after the ok the task moves and the receiver is told', () => {
  const { id } = send();
  changes = 0;
  assert.equal(tasks.decide(id, true), true);
  assert.equal(changes, 1);
  assert.deepEqual([tasks.get('me', id).status, tasks.get('me', id).approved_by], ['pending', 'owner']);
  assert.deepEqual(tasks.takeNews('dev'), { to_do: 1, results: 0 });
  assert.deepEqual(forDev(), [id]);
  assert.equal(tasks.get('dev', id).text, 'Fix it');
});

test('a denied task ends, wakes the sender, and stays unknown to the receiver', () => {
  const { id } = send();
  assert.equal(tasks.decide(id, false), true);
  assert.deepEqual(tasks.takeNews('me'), { to_do: 0, results: 1 });
  assert.match(tasks.get('me', id).result!, /^denied: .*Nothing was done/);
  assert.throws(() => tasks.get('dev', id), /task_not_found/);
  assert.deepEqual(forDev(), []);
});

test('a decision counts once', () => {
  const [yes, no] = [send('a').id, send('b').id];
  tasks.decide(yes, true);
  tasks.decide(no, false);
  assert.deepEqual([tasks.decide(yes, false), tasks.decide(no, true), tasks.decide('nope', true)], [false, false, false]);
  assert.deepEqual([yes, no].map((id) => tasks.get('me', id).status), ['pending', 'failed']);
});

test('sending again while it waits gives the same task', () => {
  const first = tasks.send('me', { to: 'dev', text: 'Fix it' });
  const again = tasks.send('me', { to: 'dev', text: 'Fix it', idempotency_key: 'another-key' });
  assert.deepEqual([again.duplicate, again.task.id], [true, first.task.id]);
});

test('trust covers one direction, and ends with it or with the access', () => {
  agents.setTrust('me', 'dev', true);
  assert.deepEqual([send('a').status, send('a').approved_by], ['pending', 'trust']);
  assert.equal(tasks.send('dev', { to: 'me', text: 'x' }).task.status, 'awaiting_approval');
  agents.setTrust('me', 'dev', false);
  assert.equal(send('b').status, 'awaiting_approval');
  agents.setTrust('me', 'dev', true);
  agents.deny('me', 'dev');
  agents.allow('me', 'dev');
  assert.equal(send('c').status, 'awaiting_approval');
  assert.equal(agents.setTrust('ops', 'me', true), false, 'no access, nothing to trust');
});

test('taking the access back cancels what waits for approval', () => {
  const { id } = send();
  agents.deny('me', 'dev');
  assert.equal(tasks.cancelWaiting('me', 'dev').cancelled, 1);
  assert.equal(tasks.decide(id, true), false);
  assert.match(tasks.get('me', id).result!, /^cancelled/);
});

test('at most 20 new tasks an hour for each pair, and a repeat is not new', () => {
  for (let n = 1; n <= 20; n += 1) send(String(n));
  assert.throws(() => send('21'), /rate_limited: .*Nothing was sent/);
  assert.equal(send('20').status, 'awaiting_approval', 'a repeat is not a new task');
  assert.equal(tasks.send('me', { to: 'ops', text: 'x' }).duplicate, false);
  now += HOUR - 1;
  assert.throws(() => send('21'), /rate_limited/);
  now += 1;
  assert.equal(send('21').status, 'awaiting_approval');
});

test('a task nobody approved or accepted in 7 days expires', () => {
  const [waiting, approved] = [send('a').id, send('b').id];
  tasks.decide(approved, true);
  now += 7 * DAY - 1;
  tasks.sweep();
  assert.deepEqual([waiting, approved].map((id) => tasks.get('me', id).status), ['awaiting_approval', 'pending']);
  now += 1;
  tasks.sweep();
  assert.match(tasks.get('me', waiting).result!, /^expired: nobody approved .*Nothing was done/);
  assert.match(tasks.get('me', approved).result!, /^expired: nobody accepted .*Nothing was done/);
  assert.deepEqual(forDev(), []);
});

test('an accepted task without a result in 60 minutes fails without a claim about what was done', () => {
  const { id } = send();
  tasks.decide(id, true);
  now += 3 * HOUR; // the clock starts when it is accepted
  tasks.updateAsConnector('laptop', HOME, id, { action: 'accept' });
  now += HOUR - 1;
  tasks.sweep();
  assert.equal(tasks.get('me', id).status, 'in_progress');
  now += 1;
  changes = 0;
  tasks.sweep();
  assert.equal(changes, 1);
  assert.match(tasks.get('me', id).result!, /^timed_out: .*may or may not/);
  assert.deepEqual(forDev(), [], 'it is not handed over again');
  assert.throws(() => tasks.updateAsConnector('laptop', HOME, id, { action: 'done', text: 'late' }), /invalid_transition/);
});

test('text and result leave the disk 24 hours after the end, and the key still prevents a second task', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ramal-erase-'));
  try {
    const path = join(dir, 'ramal.sqlite');
    start(path);
    const disk = () => ['', '-wal'].map((suffix) => readFileSync(path + suffix, 'latin1')).join('');
    const { id } = send('SECRET-TEXT '.repeat(500), { idempotency_key: 'k-1' });
    const open = send('STILL-OPEN');
    tasks.decide(id, true);
    tasks.update('dev', id, { action: 'accept' });
    tasks.update('dev', id, { action: 'done', text: 'SECRET-RESULT' });
    now += DAY - 1;
    tasks.sweep();
    assert.equal(tasks.get('me', id).result, 'SECRET-RESULT');
    assert.match(disk(), /SECRET-TEXT/);
    now += 1;
    tasks.sweep();
    assert.doesNotMatch(disk(), /SECRET-/);
    assert.match(disk(), /STILL-OPEN/, 'only what ended is deleted');
    const task = tasks.get('me', id);
    assert.deepEqual([task.status, task.text, task.result].map(String).map((s) => s.slice(0, 9)), ['done', '[deleted:', '[deleted:']);
    const again = tasks.send('me', { to: 'dev', text: 'SECRET-TEXT '.repeat(500), idempotency_key: 'k-1' });
    assert.deepEqual([again.duplicate, again.task.id], [true, id]);
    assert.throws(() => tasks.send('me', { to: 'ops', text: 'x', idempotency_key: 'k-1' }), /idempotency_conflict/);
    assert.equal(tasks.get('me', open.id).text, 'STILL-OPEN');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a database from before the approval keeps its tasks, and what had not started asks for the ok', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ramal-old-'));
  try {
    const path = join(dir, 'ramal.sqlite');
    const old = new DatabaseSync(path);
    old.exec(readFileSync(new URL('./old-database.sql', import.meta.url), 'utf8'));
    old.close();
    for (let opened = 0; opened < 2; opened += 1) sql = openSqlite(path);
    agents = new Agents(sql);
    tasks = new Tasks(sql, agents, () => 2_000);
    assert.deepEqual(['waiting', 'running', 'finished'].map((id) => tasks.get('me', id).status), ['awaiting_approval', 'in_progress', 'done']);
    assert.throws(() => tasks.get('dev', 'waiting'), /task_not_found/);
    assert.equal(tasks.get('dev', 'running').text, 'B');
    assert.equal(agents.trusts('me', 'dev'), false);
    sql.run('PRAGMA user_version = 99');
    assert.throws(() => openSqlite(path), /newer Ramal/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
