import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { requests, responses } from '../src/contract.ts';
import { openSqlite } from '../src/db.ts';
import { createHub, type Hub } from '../src/server.ts';

const EXAMPLES = new URL('../../contracts/connector/', import.meta.url);
const SESSION = {
  id: 's1',
  title: 'Login loop',
  started_at: '2026-12-29T10:00:00.000Z',
  last_active_at: '2026-12-29T11:00:00.000Z',
  message_count: 1,
};
const LIST = { limit: 20 };

let hub: Hub;
let tokens: { laptop: string; other: string; me: string; dev: string };

function start(timing = {}) {
  hub = createHub({ sql: openSqlite(':memory:'), timing: { pollMs: 40, answerMs: 80, onlineMs: 5_000, ...timing } });
  tokens = {
    laptop: hub.connectors.add('laptop'),
    other: hub.connectors.add('other'),
    me: hub.agents.add({ id: 'claude-code', description: 'Me', capabilities: ['receive_tasks'] }),
    dev: hub.agents.add({ id: 'dev', description: 'Dev', capabilities: ['receive_tasks', 'share_sessions'] }, 'laptop'),
  };
  for (const [from, to] of [['claude-code', 'dev'], ['dev', 'claude-code']] as const) {
    hub.agents.allow(from, to);
    hub.agents.setTrust(from, to, true); // approval has its own tests
  }
}

beforeEach(() => start());
afterEach(() => hub.close());

async function call(path: string, body: unknown, token = tokens.laptop, init: RequestInit = {}) {
  const response = await hub.fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }),
  );
  return { status: response.status, body: (await response.json()) as any };
}

const HOME = 'a'.repeat(32);
const WORK = 'b'.repeat(32);
const poll = (busy: string[] = [], token = tokens.laptop, instance = HOME, room = 20) =>
  call('/connector/poll', { contract: 1, instance, busy, room }, token);
const answer = (request_id: string, rest: object, token = tokens.laptop) =>
  call('/connector/answer', { contract: 1, request_id, ...rest }, token);
const move = (task_id: string, action: string, text?: string, token = tokens.laptop, instance = HOME) =>
  call('/connector/task', { contract: 1, instance, task_id, action, text }, token);
const wait = (token = tokens.me) => call('/wait', { contract: 1 }, token);
const send = (text = 'Fix it') => hub.tasks.send('claude-code', { to: 'dev', text }).task;

test('every example in contracts/connector is valid for the hub', () => {
  const files = readdirSync(EXAMPLES);
  assert.ok(files.length >= 9);
  for (const file of files) {
    const name = file.replace('.json', '').split('-')[0] as keyof typeof requests;
    const example = JSON.parse(readFileSync(new URL(file, EXAMPLES), 'utf8'));
    assert.deepEqual(requests[name].parse(example.request), example.request, file);
    assert.deepEqual(responses[name].parse(example.response), example.response, file);
  }
});

test('a question travels to the connector and its answer comes back', async () => {
  await poll();
  const listing = hub.sessions.list('claude-code', 'dev', { limit: 5, query: 'login', cursor: undefined });
  const { body } = await poll();
  assert.equal(body.requests.length, 1);
  const { request_id, ...question } = body.requests[0];
  assert.deepEqual(question, {
    kind: 'list_sessions',
    agent_id: 'dev',
    from: 'claude-code',
    input: { limit: 5, query: 'login' },
  });
  const ok = { sessions: [SESSION], next_cursor: null };
  assert.deepEqual((await answer(request_id, { ok })).body, { accepted: true });
  assert.deepEqual(await listing, ok);
  assert.deepEqual((await answer(request_id, { ok })).body, { accepted: false }, 'too late');
});

test('two questions at once each get their own answer', async () => {
  await poll();
  const read = (session_id: string) => hub.sessions.read('claude-code', 'dev', { session_id, limit: 1 });
  const both = Promise.all([read('a'), read('b')]);
  const { body } = await poll();
  for (const { request_id, input } of body.requests.toReversed()) {
    await answer(request_id, { ok: { session: { ...SESSION, id: input.session_id }, messages: [], next_cursor: null } });
  }
  assert.deepEqual((await both).map((page) => page.session.id), ['a', 'b']);
});

test('an open poll wakes up for a question and for a task', async () => {
  await hub.close();
  start({ pollMs: 5_000 });
  const started = performance.now();
  const first = poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const listing = hub.sessions.list('claude-code', 'dev', LIST);
  const question = (await first).body.requests[0];
  await answer(question.request_id, { ok: { sessions: [], next_cursor: null } });
  await listing;

  const second = poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const task = send();
  assert.equal((await second).body.tasks[0].task_id, task.id);
  assert.ok(performance.now() - started < 2_000);
});

test('closing the hub ends open polls at once', async () => {
  await hub.close();
  start({ pollMs: 60_000 });
  const open = poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await hub.close();
  assert.deepEqual((await open).body, { requests: [], tasks: [] });
});

test('a connector that is away gives agent_offline at once', async () => {
  await assert.rejects(hub.sessions.list('claude-code', 'dev', LIST), /^HubError: agent_offline: .*has not connected/);
  await hub.close();
  start({ onlineMs: 0 });
  await poll();
  await assert.rejects(hub.sessions.list('claude-code', 'dev', LIST), /agent_offline: .*less than a minute ago/);
});

test('a connector that hangs up counts as away at once', async () => {
  await hub.close();
  start({ pollMs: 5_000 });
  const line = new AbortController();
  const open = call('/connector/poll', { contract: 1, instance: HOME, busy: [], room: 20 }, tokens.laptop, { signal: line.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  line.abort();
  await open;
  await assert.rejects(hub.sessions.list('claude-code', 'dev', LIST), /agent_offline: .*less than a minute ago/);
  void poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(hub.sessions.list('claude-code', 'dev', LIST), /did not answer in time/, 'back online');
});

test('a connector that never answers gives agent_offline after the wait', async () => {
  await poll();
  await assert.rejects(hub.sessions.list('claude-code', 'dev', LIST), /agent_offline: .*did not answer in time/);
  assert.deepEqual((await poll()).body.requests, [], 'the expired question is gone');
});

test('errors from the connector become errors the agent can act on', async () => {
  const cases = [
    ['agent_offline', /^HubError: agent_offline: .*ramal doctor/],
    ['session_not_found', /^HubError: session_not_found: there is no session "s1"/],
    ['invalid_cursor', /^HubError: invalid_cursor: /],
    ['internal_error', /^Error: /],
  ] as const;
  for (const [error, expected] of cases) {
    await poll();
    const reading = hub.sessions.read('claude-code', 'dev', { session_id: 's1', limit: 1 });
    const checked = assert.rejects(reading, expected);
    await answer((await poll()).body.requests[0].request_id, { error });
    await checked;
  }
});

test('an answer out of the agreed format never reaches the agent', async () => {
  const message = { role: 'user', at: SESSION.started_at };
  const page = (messages: object[]) => ({ session: SESSION, messages, next_cursor: null });
  const bad = [
    { nope: true },
    page([{ ...message, role: 'system', text: 'x' }]),
    page([{ ...message, text: 'x'.repeat(20_000) }, { ...message, text: 'x'.repeat(20_001) }]),
  ];
  for (const ok of bad) {
    await poll();
    const checked = assert.rejects(hub.sessions.read('claude-code', 'dev', { session_id: 's1', limit: 9 }), {
      name: /ZodError/,
    });
    await answer((await poll()).body.requests[0].request_id, { ok });
    await checked;
  }
});

test('a connector only touches its own agents', async () => {
  await poll();
  await poll([], tokens.other);
  const listing = hub.sessions.list('claude-code', 'dev', LIST);
  const task = send();
  assert.deepEqual((await poll([], tokens.other)).body, { requests: [], tasks: [] });
  const { requests: mine } = (await poll()).body;
  const ok = { sessions: [], next_cursor: null };
  assert.deepEqual((await answer(mine[0].request_id, { ok: 'forged' }, tokens.other)).body, { accepted: false });
  assert.equal((await move(task.id, 'accept', undefined, tokens.other)).body.error.code, 'task_not_found');
  await answer(mine[0].request_id, { ok });
  assert.deepEqual(await listing, ok);
});

test('a task goes to the connector until it holds it, and comes back if it stops', async () => {
  const task = send();
  const job = { task_id: task.id, agent_id: 'dev', from: 'claude-code', text: 'Fix it' };
  assert.deepEqual((await poll()).body.tasks, [{ ...job, status: 'pending', accepted_at: null, approved: false }]);
  assert.deepEqual((await poll([task.id])).body.tasks, []);
  assert.deepEqual((await move(task.id, 'accept')).body, { task_id: task.id, status: 'in_progress' });
  assert.deepEqual((await poll([task.id])).body.tasks, []);
  const [again] = (await poll()).body.tasks;
  assert.equal(again.status, 'in_progress');
  assert.ok(Math.abs(Date.parse(again.accepted_at) - Date.now()) < 5_000);
  assert.equal((await move(task.id, 'done', 'Done')).body.status, 'done');
  assert.deepEqual((await poll()).body.tasks, []);
  assert.equal(hub.tasks.get('claude-code', task.id).result, 'Done');
  const repeated = await move(task.id, 'done', 'Again');
  assert.deepEqual([repeated.status, repeated.body.error.code], [409, 'invalid_transition']);
});

test('agent and connector cannot finish what the other accepted', async () => {
  const byAgent = send('one');
  hub.tasks.update('dev', byAgent.id, { action: 'accept' });
  assert.deepEqual((await poll()).body.tasks, []);
  assert.equal((await move(byAgent.id, 'done', 'x')).body.error.code, 'invalid_transition');
  const byConnector = send('two');
  await move(byConnector.id, 'accept');
  assert.throws(() => hub.tasks.update('dev', byConnector.id, { action: 'done', text: 'x' }), /invalid_transition/);
});

test('wait tells each piece of news once, and only news', async () => {
  assert.deepEqual((await wait()).body, { to_do: 0, results: 0 });
  const task = send();
  await move(task.id, 'accept');
  assert.deepEqual((await wait()).body, { to_do: 0, results: 0 }, 'accepting is not news');
  const open = wait();
  await move(task.id, 'fail', 'No');
  assert.deepEqual((await open).body, { to_do: 0, results: 1 });
  assert.deepEqual((await wait()).body, { to_do: 0, results: 0 });
  hub.tasks.send('dev', { to: 'claude-code', text: 'Look' });
  assert.deepEqual((await wait()).body, { to_do: 1, results: 0 });
  assert.deepEqual((await wait()).body, { to_do: 0, results: 0 });
});

test('what the agent already read is not news, but a look before the end does not hide the result', async () => {
  const seen = send('one');
  await move(seen.id, 'accept');
  hub.tasks.get('claude-code', seen.id);
  await move(seen.id, 'done', 'ok');
  assert.equal((await wait()).body.results, 1, 'looked before it ended');
  const read = send('two');
  await move(read.id, 'accept');
  await move(read.id, 'done', 'ok');
  hub.tasks.get('claude-code', read.id);
  assert.equal((await wait()).body.results, 0);
  hub.tasks.send('dev', { to: 'claude-code', text: 'Look' });
  hub.tasks.inbox('claude-code', 20);
  assert.equal((await wait()).body.to_do, 0);
});

test('hello says who the connector is and which agents it serves', async () => {
  const { body } = await call('/connector/hello', { contract: 1 });
  assert.deepEqual(body, { contract: 1, connector_id: 'laptop', agents: ['dev'] });
});

test('each token only opens its own door', async () => {
  for (const path of ['/connector/hello', '/connector/poll', '/connector/answer', '/connector/task']) {
    assert.equal((await call(path, { contract: 1 }, tokens.dev)).status, 401, path);
  }
  assert.equal((await wait(tokens.laptop)).status, 401);
  assert.equal((await wait('')).status, 401);
  const mcp = await hub.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { host: '127.0.0.1', authorization: `Bearer ${tokens.laptop}` },
    }),
  );
  assert.equal(mcp.status, 401);
  hub.connectors.revoke('laptop');
  assert.equal((await poll()).status, 401);
});

test('a wrong call gets a clear answer', async () => {
  const old = await call('/connector/hello', { contract: 0 });
  assert.deepEqual([old.status, old.body.error.code], [426, 'update_connector']);
  const fresh = await call('/connector/hello', { contract: 2, extra: true });
  assert.deepEqual([fresh.status, fresh.body.error.code], [426, 'update_hub']);
  assert.equal((await call('/connector/hello', {})).status, 400);
  assert.equal((await call('/connector/hello', 'nope')).status, 400);
  assert.equal((await call('/connector/hello', 'null')).status, 400);
  assert.equal((await call('/connector/poll', { contract: 1, bussy: [] })).status, 400);
  assert.equal((await call('/connector/hello', `"${'x'.repeat(1024 * 1024)}"`)).status, 413);
  const get = await hub.fetch(
    new Request('http://127.0.0.1/connector/hello', {
      headers: { host: '127.0.0.1', authorization: `Bearer ${tokens.laptop}` },
    }),
  );
  assert.equal(get.status, 405);
  const rebound = await hub.fetch(new Request('http://127.0.0.1/connector/hello', { method: 'POST', headers: { host: 'evil.example' } }));
  assert.equal(rebound.status, 403);
});

test('an unexpected failure is logged without its details', async () => {
  const log = mock.method(console, 'error', () => {});
  mock.method(hub.connectors, 'agentsOf', () => {
    throw new TypeError('secret /Users/someone');
  });
  const { status, body } = await call('/connector/hello', { contract: 1 });
  assert.equal(status, 500);
  const printed = JSON.stringify(log.mock.calls.map((entry) => entry.arguments));
  assert.match(printed, /TypeError/);
  assert.doesNotMatch(printed + JSON.stringify(body), /secret/);
  mock.restoreAll();
});

test('one token serves one computer, and another one never gets a task that already started', async () => {
  const task = send();
  await poll();
  await move(task.id, 'accept');
  const refused = await poll([], tokens.laptop, WORK);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'already_connected']);

  hub.close();
  start({ onlineMs: 0 });
  const started = send('started');
  await poll();
  await move(started.id, 'accept');
  const waiting = send('waiting');
  const moved = await poll([], tokens.laptop, WORK);
  assert.deepEqual(moved.body.tasks.map((job: { task_id: string }) => job.task_id), [waiting.id]);
  assert.equal((await move(started.id, 'done', 'x', tokens.laptop, WORK)).body.error.code, 'invalid_transition');
  assert.equal((await poll()).body.tasks[0].task_id, started.id, 'the first computer still gets it');
});

test('a connector says how many tasks it still takes', async () => {
  for (const text of ['one', 'two', 'three']) send(text);
  assert.equal((await poll([], tokens.laptop, HOME, 2)).body.tasks.length, 2);
  assert.equal((await poll([], tokens.laptop, HOME, 0)).body.tasks.length, 0);
});

test('revoking a token also ends the calls that are already open', async () => {
  await hub.close();
  start({ pollMs: 5_000 });
  const open = [poll(), wait()];
  await new Promise((resolve) => setTimeout(resolve, 20));
  hub.connectors.revoke('laptop');
  hub.agents.revoke('claude-code');
  hub.tasks.send('dev', { to: 'claude-code', text: 'secret' });
  for (const { status, body } of await Promise.all(open)) {
    assert.equal(status, 401);
    assert.doesNotMatch(JSON.stringify(body), /secret/);
  }
});

test('news is kept when whoever waited for it hung up', async () => {
  await hub.close();
  start({ pollMs: 5_000 });
  const line = new AbortController();
  const open = call('/wait', { contract: 1 }, tokens.me, { signal: line.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  line.abort();
  hub.tasks.send('dev', { to: 'claude-code', text: 'Look' });
  await open;
  assert.equal((await wait()).body.to_do, 1);
});

test('a result nobody read stays in the inbox after a day', async () => {
  await hub.close();
  let now = Date.now();
  hub = createHub({ sql: openSqlite(':memory:'), now: () => now });
  hub.agents.add({ id: 'claude-code', description: 'Me', capabilities: [] });
  hub.agents.add({ id: 'dev', description: 'Dev', capabilities: ['receive_tasks'] });
  hub.agents.allow('claude-code', 'dev');
  hub.agents.setTrust('claude-code', 'dev', true);
  const task = send();
  hub.tasks.update('dev', task.id, { action: 'accept' });
  hub.tasks.update('dev', task.id, { action: 'done', text: 'ok' });
  now += 25 * 60 * 60 * 1000;
  assert.deepEqual(hub.tasks.takeNews('claude-code'), { to_do: 0, results: 1 });
  assert.equal(hub.tasks.inbox('claude-code', 20).results.length, 1);
  assert.equal(hub.tasks.inbox('claude-code', 20).results.length, 0, 'read, and older than a day');
});
