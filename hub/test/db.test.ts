import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSqlite } from '../src/db.ts';

test('transaction rolls back when the callback throws', () => {
  const sql = openSqlite(':memory:');
  assert.throws(
    () =>
      sql.transaction(() => {
        sql.run("INSERT INTO links (from_agent, to_agent) VALUES ('a', 'b')");
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.deepEqual(sql.run('SELECT * FROM links'), []);
});

test('transaction keeps the changes and returns the value', () => {
  const sql = openSqlite(':memory:');
  const value = sql.transaction(() => {
    sql.run('INSERT INTO links (from_agent, to_agent) VALUES (?, ?)', 'a', 'b');
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(sql.run('SELECT * FROM links').length, 1);
});
