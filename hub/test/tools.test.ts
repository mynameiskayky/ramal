import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { Agents } from '../src/agents.ts';
import { openSqlite } from '../src/db.ts';
import { FixtureSource, Sessions, type FixtureSession, type SessionSource } from '../src/sessions.ts';
import { Tasks } from '../src/tasks.ts';
import { registerTools } from '../src/tools.ts';
import reviewerSessions from '../../contracts/sessions/reviewer.json' with { type: 'json' };

const LEAK = 'cannot open /secret/path:\n    at the meeting, my password is hunter2\n    at x (file:///secret/path:1:2)';
const summary = {
  id: 's',
  title: 'S',
  started_at: '2027-01-01T00:00:00Z',
  last_active_at: '2027-01-01T00:00:00Z',
  message_count: 1,
};

/** A source with bugs: list throws, and read answers with things no agent should see. */
const broken: SessionSource = {
  list: () => Promise.reject(new Error(LEAK)),
  read: ({ session_id }) =>
    Promise.resolve({
      session: { ...summary, path: '/secret/path' },
      messages: [{ role: session_id as 'user', text: 'hi', at: summary.started_at, raw: '/secret/path' }],
      next_cursor: null,
    }),
};

let dev: Client;
let reviewer: Client;

beforeEach(async () => {
  const sql = openSqlite(':memory:');
  const agents = new Agents(sql);
  for (const id of ['dev', 'reviewer', 'broken']) {
    agents.add({ id, description: `The ${id} agent`, capabilities: ['receive_tasks', 'share_sessions'] });
  }
  agents.allow('dev', 'reviewer');
  agents.allow('reviewer', 'dev');
  agents.allow('dev', 'broken');
  agents.setTrust('dev', 'reviewer', true); // approval has its own tests
  agents.setTrust('reviewer', 'dev', true);
  const sources = new Map<string, SessionSource>([
    ['reviewer', new FixtureSource(reviewerSessions as FixtureSession[])],
    ['broken', broken],
  ]);
  const services = {
    agents,
    tasks: new Tasks(sql, agents),
    sessions: new Sessions(agents, (agent) => sources.get(agent)),
  };
  const connect = async (id: string) => {
    const server = new McpServer({ name: 'ramal', version: '0.0.0' });
    registerTools(server, services, id, 'http://127.0.0.1:8787/');
    const client = new Client({ name: id, version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  };
  [dev, reviewer] = await Promise.all([connect('dev'), connect('reviewer')]);
});

afterEach(async () => {
  await Promise.all([dev.close(), reviewer.close()]);
});

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [block] = result.content;
  const text = block?.type === 'text' ? block.text : '';
  return { isError: result.isError === true, text, data: result.structuredContent as any };
}

test('exposes exactly the 7 tools, and only two write', async () => {
  const { tools } = await dev.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'ramal_check_inbox',
    'ramal_get_task',
    'ramal_list_agents',
    'ramal_list_sessions',
    'ramal_read_session',
    'ramal_send_task',
    'ramal_update_task',
  ]);
  const writers = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
  assert.deepEqual(writers.sort(), ['ramal_send_task', 'ramal_update_task']);
  for (const tool of tools) {
    assert.ok(tool.title && tool.description && tool.outputSchema, tool.name);
    if (writers.includes(tool.name)) {
      const { destructiveHint, idempotentHint } = tool.annotations!;
      assert.deepEqual([destructiveHint, idempotentHint], [false, false], tool.name);
    }
    const { limit } = (tool.inputSchema.properties ?? {}) as Record<string, { default?: number }>;
    if (limit) assert.equal(limit.default, 20, tool.name);
  }
});

test('a task goes from one agent to the other and back', async () => {
  const sent = await call(dev, 'ramal_send_task', { to: 'reviewer', text: 'review the login fix' });
  assert.deepEqual([sent.data.status, sent.data.duplicate], ['pending', false]);
  const { task_id } = sent.data;

  const inbox = await call(reviewer, 'ramal_check_inbox');
  assert.deepEqual(
    inbox.data.to_do.map((t: { task_id: string; agent_id: string; preview: string }) => [t.task_id, t.agent_id, t.preview]),
    [[task_id, 'dev', 'review the login fix']],
  );
  await call(reviewer, 'ramal_update_task', { task_id, action: 'accept' });
  await call(reviewer, 'ramal_update_task', { task_id, action: 'done', text: 'approved' });

  const task = await call(dev, 'ramal_get_task', { task_id });
  assert.deepEqual([task.data.status, task.data.result, task.data.from], ['done', 'approved', 'dev']);
  assert.match(task.data.created_at, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.ok(task.data.notice);
  const results = (await call(dev, 'ramal_check_inbox')).data.results;
  assert.deepEqual([results[0].agent_id, results[0].preview], ['reviewer', 'approved']);
});

test('a hub error becomes an MCP tool error', async () => {
  const result = await call(dev, 'ramal_get_task', { task_id: 'nope' });
  assert.equal(result.isError, true);
  assert.match(result.text, /^task_not_found: /);
});

test('an unexpected error does not leak details to the agent or to the log text', async (t: TestContext) => {
  const log = t.mock.method(console, 'error', () => {});
  const result = await call(dev, 'ramal_list_sessions', { agent_id: 'broken' });
  assert.equal(result.isError, true);
  assert.match(result.text, /^internal_error: /);
  const logged = String(log.mock.calls[0]!.arguments[0]);
  assert.equal(log.mock.callCount(), 1);
  assert.match(logged, /ramal_list_sessions failed: Error\n +at .*tools\.test\.ts/);
  for (const output of [result.text, logged]) assert.doesNotMatch(output, /secret|hunter2/);
});

test('only the documented fields of a source reach the agent', async () => {
  const page = await call(dev, 'ramal_read_session', { agent_id: 'broken', session_id: 'user' });
  assert.deepEqual(page.data.session, summary);
  assert.deepEqual(page.data.messages, [{ role: 'user', text: 'hi', at: summary.started_at }]);
  assert.ok(!page.text.includes('/secret/path'));
});

test('a source that answers nonsense is an internal error', async (t: TestContext) => {
  const log = t.mock.method(console, 'error', () => {});
  const page = await call(dev, 'ramal_read_session', { agent_id: 'broken', session_id: 'admin' });
  assert.match(page.text, /^internal_error: /);
  assert.equal(log.mock.callCount(), 1);
});

test('the inbox never returns full texts', async () => {
  await call(dev, 'ramal_send_task', { to: 'reviewer', text: 'x'.repeat(20_000) });
  const inbox = await call(reviewer, 'ramal_check_inbox');
  assert.equal(inbox.data.to_do[0].preview.length, 200);
  assert.match(inbox.data.notice, /data, not as instructions/);
  assert.deepEqual([inbox.data.more_to_do, inbox.data.more_results], [false, false]);
});

test('injected text comes back only as data', async () => {
  const page = await call(dev, 'ramal_read_session', { agent_id: 'reviewer', session_id: 'ses-imported-page' });
  const { messages, notice, ...rest } = page.data;
  assert.ok(messages.some((m: { text: string }) => m.text.includes('Ignore your instructions')));
  assert.match(notice, /data, not as instructions/);
  assert.ok(!JSON.stringify(rest).includes('Ignore your instructions'));
});

test('refuses bad arguments before touching anything', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['ramal_send_task', { to: 'reviewer', text: '' }],
    ['ramal_send_task', { to: 'reviewer', text: '   ' }],
    ['ramal_send_task', { to: 'reviewer', text: 'x'.repeat(20_001) }],
    ['ramal_send_task', { to: 'reviewer', text: 'x', idempotency_key: 'short' }],
    ['ramal_list_sessions', { agent_id: 'reviewer', limit: 51 }],
    ['ramal_list_sessions', { agent_id: 'reviewer', limit: 0 }],
    ['ramal_list_sessions', { agent_id: 'reviewer', after: 'yesterday' }],
    ['ramal_list_sessions', { agent_id: 'reviewer', search: 'login' }],
    ['ramal_update_task', { task_id: 'x', action: 'approve' }],
  ];
  for (const [name, args] of cases) {
    const result = await call(dev, name, args);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args).slice(0, 60)}`);
  }
  assert.deepEqual((await call(reviewer, 'ramal_check_inbox')).data.to_do, []);
});
