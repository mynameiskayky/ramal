import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Agents, type Agent } from '../src/agents.ts';
import { openSqlite, type Sql } from '../src/db.ts';

const dev: Agent = { id: 'dev', description: 'Writes code', capabilities: ['receive_tasks'] };
const reviewer: Agent = {
  id: 'reviewer',
  description: 'Reviews code',
  capabilities: ['receive_tasks', 'share_sessions'],
};

let sql: Sql;
let agents: Agents;

beforeEach(() => {
  sql = openSqlite(':memory:');
  agents = new Agents(sql);
});

function messageFor(from: string, to: string): string {
  try {
    agents.requireVisible(from, to);
  } catch (error) {
    return (error as Error).message.replaceAll(to, 'X');
  }
  return 'no error';
}

test('stores only the hash of the token', () => {
  const token = agents.add(dev);
  assert.match(token, /^rml_[\w-]{43}$/);
  assert.ok(!JSON.stringify(sql.run('SELECT * FROM agents')).includes(token));
  assert.deepEqual(agents.authenticate(token), dev);
});

test('a wrong or revoked token does not authenticate', () => {
  const token = agents.add(dev);
  assert.equal(agents.authenticate('rml_wrong'), null);
  assert.equal(agents.authenticate(''), null);
  agents.revoke('dev');
  assert.equal(agents.authenticate(token), null);
});

test('permission has a direction', () => {
  agents.add(dev);
  agents.add(reviewer);
  agents.allow('dev', 'reviewer');
  assert.deepEqual(agents.visibleTo('dev'), [reviewer]);
  assert.deepEqual(agents.visibleTo('reviewer'), []);
  assert.deepEqual(agents.requireVisible('dev', 'reviewer'), reviewer);
});

test('a hidden agent and a missing agent give the same error', () => {
  agents.add(dev);
  agents.add(reviewer);
  assert.match(messageFor('reviewer', 'dev'), /^agent_not_found: /);
  assert.equal(messageFor('reviewer', 'dev'), messageFor('reviewer', 'ghost'));
});

test('refuses ids that could confuse people or logs', () => {
  for (const id of ['', 'a', 'Dev', '1dev', 'dev agent', 'dev\n', 'x'.repeat(33)]) {
    assert.throws(() => agents.add({ ...dev, id }), /invalid_input/, JSON.stringify(id));
  }
});

test('refuses a second agent with the same id and links to unknown agents', () => {
  agents.add(dev);
  assert.throws(() => agents.add(dev), /invalid_input/);
  assert.throws(() => agents.allow('dev', 'ghost'), /agent_not_found/);
  assert.throws(() => agents.allow('dev', 'dev'), /invalid_input/);
});
