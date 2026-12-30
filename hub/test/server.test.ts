import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openSqlite, type Sql } from '../src/db.ts';
import { createHub, type Hub } from '../src/server.ts';

const URL_ = 'http://127.0.0.1/mcp';

let sql: Sql;
let hub: Hub;
let tokens: Record<'dev' | 'reviewer', string>;
let clients: Client[];

beforeEach(() => {
  sql = openSqlite(':memory:');
  hub = createHub({ sql, sources: new Map() });
  const add = (id: string) => hub.agents.add({ id, description: id, capabilities: ['receive_tasks'] });
  tokens = { dev: add('dev'), reviewer: add('reviewer') };
  for (const [from, to] of [['dev', 'reviewer'], ['reviewer', 'dev']] as const) {
    hub.agents.allow(from, to);
    hub.agents.setTrust(from, to, true); // approval has its own tests
  }
  clients = [];
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await hub.close();
});

/** A request as Node would deliver it. A hand-made Request has no Host header. */
function request(headers: Record<string, string> = {}, url = URL_): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      host: '127.0.0.1',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function connect(agent: 'dev' | 'reviewer') {
  const client = new Client({ name: agent, version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_), {
      requestInit: { headers: bearer(tokens[agent]) },
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('host', '127.0.0.1');
        return hub.fetch(new Request(url, { ...init, headers }));
      },
    }),
  );
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as any;
  };
}

test('no token, wrong token and revoked token get 401', async () => {
  assert.equal((await hub.fetch(request(bearer(tokens.dev)))).status, 200);
  assert.equal((await hub.fetch(request())).status, 401);
  assert.equal((await hub.fetch(request(bearer('rml_wrong')))).status, 401);
  hub.agents.revoke('dev');
  assert.equal((await hub.fetch(request(bearer(tokens.dev)))).status, 401);
});

test('a token in the URL is not accepted', async () => {
  const response = await hub.fetch(request({}, `${URL_}?token=${tokens.dev}&access_token=${tokens.dev}`));
  assert.equal(response.status, 401);
});

test('a foreign Host or Origin gets 403, even with a good token', async () => {
  const good = bearer(tokens.dev);
  assert.equal((await hub.fetch(request({ ...good, host: 'evil.com' }))).status, 403);
  assert.equal((await hub.fetch(request({ ...good, origin: 'https://evil.com' }))).status, 403);
});

test('only /mcp exists', async () => {
  const response = await hub.fetch(request(bearer(tokens.dev), 'http://127.0.0.1/admin'));
  assert.equal(response.status, 404);
});

test('a task goes and comes back between two real clients, both ways', async () => {
  const [dev, reviewer] = await Promise.all([connect('dev'), connect('reviewer')]);

  const { task_id } = await dev('ramal_send_task', { to: 'reviewer', text: 'review the login fix' });
  assert.equal((await reviewer('ramal_check_inbox')).to_do[0].task_id, task_id);
  await reviewer('ramal_update_task', { task_id, action: 'accept' });
  await reviewer('ramal_update_task', { task_id, action: 'done', text: 'one question first' });
  assert.equal((await dev('ramal_get_task', { task_id })).result, 'one question first');

  const back = await reviewer('ramal_send_task', { to: 'dev', text: 'which flag?', reply_to: task_id });
  await dev('ramal_update_task', { task_id: back.task_id, action: 'accept' });
  await dev('ramal_update_task', { task_id: back.task_id, action: 'done', text: 'renew-on-401' });
  const answer = await reviewer('ramal_get_task', { task_id: back.task_id });
  const { conversation_id } = await dev('ramal_get_task', { task_id });
  assert.deepEqual([answer.result, answer.hop, answer.conversation_id], ['renew-on-401', 2, conversation_id]);
});

test('two identical sends at the same time create one task', async () => {
  const dev = await connect('dev');
  const send = () => dev('ramal_send_task', { to: 'reviewer', text: 'review', idempotency_key: 'same-key-1' });
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.task_id, b.task_id);
  assert.deepEqual([a.duplicate, b.duplicate].sort(), [false, true]);
  assert.equal(sql.run('SELECT * FROM tasks').length, 1);
});
