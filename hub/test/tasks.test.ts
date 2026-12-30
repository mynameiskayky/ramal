import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Agents } from '../src/agents.ts';
import { openSqlite, type Sql } from '../src/db.ts';
import { Tasks } from '../src/tasks.ts';

const DAY = 24 * 60 * 60 * 1000;
const EMPTY = { to_do: [], more_to_do: false, results: [], more_results: false };

let sql: Sql;
let tasks: Tasks;
let now: number;

beforeEach(() => {
  now = 1_800_000_000_000;
  sql = openSqlite(':memory:');
  const agents = new Agents(sql);
  for (const id of ['dev', 'reviewer', 'outsider']) {
    agents.add({ id, description: id, capabilities: ['receive_tasks'] });
  }
  agents.add({ id: 'mute', description: 'mute', capabilities: [] });
  for (const [from, to] of [
    ['dev', 'reviewer'],
    ['reviewer', 'dev'],
    ['dev', 'outsider'],
    ['dev', 'mute'],
  ] as const) {
    agents.allow(from, to);
    agents.setTrust(from, to, true); // approval has its own tests
  }
  tasks = new Tasks(sql, agents, () => now);
});

const send = (text = 'review login', extra: { idempotency_key?: string; reply_to?: string } = {}) =>
  tasks.send('dev', { to: 'reviewer', text, ...extra });

function finish(id: string, text = 'looks good') {
  tasks.update('reviewer', id, { action: 'accept' });
  return tasks.update('reviewer', id, { action: 'done', text });
}

test('same key returns the original task', () => {
  const a = send('review login', { idempotency_key: 'k-1' });
  const b = send('review login', { idempotency_key: 'k-1' });
  assert.equal(b.task.id, a.task.id);
  assert.deepEqual([a.duplicate, b.duplicate], [false, true]);
  assert.equal(sql.run('SELECT * FROM tasks').length, 1);
});

test('same key still returns the original after it finished', () => {
  const a = send('review login', { idempotency_key: 'k-1' });
  finish(a.task.id);
  const b = send('review login', { idempotency_key: 'k-1' });
  assert.deepEqual([b.task.id, b.task.status, b.duplicate], [a.task.id, 'done', true]);
});

test('same text is a duplicate only while the task is open', () => {
  const a = send('run the tests', { idempotency_key: 'k-1' });
  assert.equal(send('run the tests', { idempotency_key: 'k-2' }).task.id, a.task.id);
  assert.equal(send('run the tests').task.id, a.task.id);
  finish(a.task.id);
  assert.notEqual(send('run the tests', { idempotency_key: 'k-3' }).task.id, a.task.id);
});

test('a key that matched an open duplicate stays tied to that task', () => {
  const a = send('run the tests', { idempotency_key: 'k-1' });
  send('run the tests', { idempotency_key: 'k-2' });
  finish(a.task.id);
  assert.equal(send('run the tests', { idempotency_key: 'k-2' }).task.id, a.task.id);
});

test('same key with other content is a conflict', () => {
  const a = send('one', { idempotency_key: 'k-1' });
  assert.throws(() => send('two', { idempotency_key: 'k-1' }), /^HubError: idempotency_conflict/);
  assert.throws(() => send('one', { idempotency_key: 'k-1', reply_to: a.task.id }), /idempotency_conflict/);
  assert.throws(
    () => tasks.send('dev', { to: 'outsider', text: 'one', idempotency_key: 'k-1' }),
    /idempotency_conflict/,
  );
});

test('the same text to another agent, or as a reply, is another task', () => {
  const a = send('run the tests').task;
  const other = tasks.send('dev', { to: 'outsider', text: 'run the tests' });
  const reply = send('run the tests', { reply_to: a.id });
  assert.deepEqual([other.duplicate, reply.duplicate], [false, false]);
  assert.equal(new Set([a.id, other.task.id, reply.task.id]).size, 3);
});

test('text with half an emoji can be sent again with the same key', () => {
  const text = 'bad \ud83d end';
  const a = send(text, { idempotency_key: 'k-1' });
  assert.deepEqual([send(text, { idempotency_key: 'k-1' }).task.id, send(text).task.id], [a.task.id, a.task.id]);
});

test('two agents can use the same key', () => {
  const a = send('x', { idempotency_key: 'k-1' });
  const b = tasks.send('reviewer', { to: 'dev', text: 'x', idempotency_key: 'k-1' });
  assert.notEqual(a.task.id, b.task.id);
});

test('only one session can accept', () => {
  const { task } = send();
  assert.equal(tasks.update('reviewer', task.id, { action: 'accept' }).status, 'in_progress');
  assert.throws(() => tasks.update('reviewer', task.id, { action: 'accept' }), /invalid_transition/);
});

test('a task must be accepted before it ends, and ends only once', () => {
  const { task } = send();
  assert.throws(() => tasks.update('reviewer', task.id, { action: 'done', text: 'x' }), /invalid_transition/);
  finish(task.id, 'first');
  assert.throws(() => tasks.update('reviewer', task.id, { action: 'fail', text: 'x' }), /invalid_transition/);
  assert.equal(tasks.get('dev', task.id).result, 'first');
});

test('done and fail need a text', () => {
  const { task } = send();
  tasks.update('reviewer', task.id, { action: 'accept' });
  assert.throws(() => tasks.update('reviewer', task.id, { action: 'done' }), /invalid_input/);
  assert.throws(() => tasks.update('reviewer', task.id, { action: 'fail', text: '  ' }), /invalid_input/);
  assert.equal(tasks.update('reviewer', task.id, { action: 'fail', text: 'no access' }).status, 'failed');
});

test('the result reaches the sender and leaves the to-do list', () => {
  const { task } = send();
  assert.deepEqual(tasks.inbox('reviewer', 20).to_do.map((t) => t.id), [task.id]);
  assert.deepEqual(tasks.inbox('dev', 20), EMPTY);
  finish(task.id);
  assert.equal(tasks.inbox('dev', 20).results[0]?.result, 'looks good');
  assert.deepEqual(tasks.inbox('reviewer', 20), EMPTY);
});

test('the inbox is ordered, limited, and drops results after a day', () => {
  const ids = ['a', 'b', 'c'].map((text) => {
    now += 1;
    return send(text).task.id;
  });
  assert.deepEqual(tasks.inbox('reviewer', 2).to_do.map((t) => t.id), ids.slice(0, 2));
  assert.equal(tasks.inbox('reviewer', 2).more_to_do, true);
  assert.equal(tasks.inbox('reviewer', 3).more_to_do, false);
  for (const id of ids) {
    now += 1;
    finish(id);
  }
  assert.deepEqual(tasks.inbox('dev', 2).results.map((t) => t.id), [ids[2], ids[1]]);
  assert.equal(tasks.inbox('dev', 2).more_results, true);
  assert.equal(tasks.inbox('dev', 3).more_results, false);
  now += DAY + 1;
  assert.deepEqual(tasks.inbox('dev', 20).results, []);
});

test('an outsider sees the same error as for a missing id', () => {
  const { task } = send();
  const messageFor = (id: string) => {
    try {
      tasks.get('outsider', id);
    } catch (error) {
      return (error as Error).message.replaceAll(id, 'X');
    }
    return 'no error';
  };
  assert.match(messageFor(task.id), /^task_not_found: /);
  assert.equal(messageFor(task.id), messageFor('nope'));
  assert.throws(() => tasks.update('outsider', task.id, { action: 'accept' }), /task_not_found/);
});

test('the sender cannot accept or finish the task', () => {
  const { task } = send();
  assert.throws(() => tasks.update('dev', task.id, { action: 'accept' }), /not_your_task/);
  tasks.update('reviewer', task.id, { action: 'accept' });
  assert.throws(() => tasks.update('dev', task.id, { action: 'done', text: 'x' }), /not_your_task/);
  assert.throws(() => tasks.update('dev', task.id, { action: 'fail', text: 'x' }), /not_your_task/);
});

test('refuses agents that cannot be reached or do not take tasks', () => {
  assert.throws(() => tasks.send('reviewer', { to: 'outsider', text: 'x' }), /agent_not_found/);
  assert.throws(() => tasks.send('dev', { to: 'mute', text: 'x' }), /not_supported/);
});

test('a reply joins the conversation, and the seventh task is refused', () => {
  let last = send('1').task;
  const conversation = last.conversation_id;
  for (let n = 2; n <= 6; n += 1) {
    const [from, to] = n % 2 ? ['dev', 'reviewer'] : ['reviewer', 'dev'];
    last = tasks.send(from!, { to: to!, text: String(n), reply_to: last.id }).task;
    assert.deepEqual([last.hop, last.conversation_id], [n, conversation]);
  }
  assert.throws(() => send('7', { reply_to: last.id }), /hop_limit/);
});

test('replying many times to the same task does not dodge the limit', () => {
  const first = send('1').task;
  for (let n = 2; n <= 6; n += 1) send(String(n), { reply_to: first.id });
  assert.throws(() => send('7', { reply_to: first.id }), /hop_limit/);
});

test('cannot reply to a task between other agents', () => {
  const other = tasks.send('dev', { to: 'outsider', text: 'x' }).task;
  assert.throws(() => tasks.send('reviewer', { to: 'dev', text: 'y', reply_to: other.id }), /task_not_found/);
  assert.throws(() => send('y', { reply_to: other.id }), /task_not_found/);
});
