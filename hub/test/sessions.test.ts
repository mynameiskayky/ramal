import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Agents } from '../src/agents.ts';
import { openSqlite } from '../src/db.ts';
import { FixtureSource, Sessions, type FixtureSession, type SessionMessage } from '../src/sessions.ts';
import reviewerSessions from '../../contracts/sessions/reviewer.json' with { type: 'json' };

const fixtures = reviewerSessions as FixtureSession[];
const LOGIN = 'ses-login-token';
const PRIVATE = 'ses-private-notes';

let agents: Agents;

beforeEach(() => {
  agents = new Agents(openSqlite(':memory:'));
  for (const id of ['dev', 'reviewer', 'outsider']) {
    agents.add({ id, description: id, capabilities: ['share_sessions'] });
  }
  agents.allow('dev', 'reviewer');
  agents.allow('dev', 'outsider');
  agents.add({ id: 'closed', description: 'closed', capabilities: ['receive_tasks'] });
  agents.allow('dev', 'closed');
});

const withSessions = (sessions: FixtureSession[]) => {
  const source = new FixtureSource(sessions);
  return new Sessions(agents, (agent) => (['reviewer', 'closed'].includes(agent) ? source : undefined));
};

const withTexts = (...texts: string[]) =>
  withSessions([
    {
      id: 'big',
      title: 'Big',
      started_at: '2027-01-01T00:00:00Z',
      last_active_at: '2027-01-01T00:00:00Z',
      shared: true,
      messages: texts.map((text) => ({ role: 'user', text, at: '2027-01-01T00:00:00Z' })),
    },
  ]);

test('a private session is invisible, even by exact id', async () => {
  const sessions = withSessions(fixtures);
  const { sessions: listed } = await sessions.list('dev', 'reviewer', { limit: 50 });
  assert.ok(fixtures.some((s) => s.id === PRIVATE && !s.shared));
  assert.ok(listed.length > 0 && listed.every((s) => s.id !== PRIVATE));
  const messageFor = async (id: string) => {
    const error = await sessions.read('dev', 'reviewer', { session_id: id, limit: 20 }).catch((e: Error) => e);
    return (error as Error).message.replaceAll(id, 'X');
  };
  assert.match(await messageFor(PRIVATE), /^session_not_found: /);
  assert.equal(await messageFor(PRIVATE), await messageFor('nope'));
});

test('listing returns metadata only, newest first, and can be filtered and paged', async () => {
  const sessions = withSessions(fixtures);
  const all = await sessions.list('dev', 'reviewer', { limit: 50 });
  assert.deepEqual(Object.keys(all.sessions[0]!).sort(), [
    'id',
    'last_active_at',
    'message_count',
    'started_at',
    'title',
  ]);
  const dates = all.sessions.map((s) => Date.parse(s.last_active_at));
  assert.deepEqual(dates, dates.toSorted((a, b) => b - a));

  const found = await sessions.list('dev', 'reviewer', { query: 'LOGIN', limit: 50 });
  assert.deepEqual(found.sessions.map((s) => s.id), [LOGIN]);

  const { last_active_at } = found.sessions[0]!;
  const after = await sessions.list('dev', 'reviewer', { after: last_active_at, limit: 50 });
  const before = await sessions.list('dev', 'reviewer', { before: last_active_at, limit: 50 });
  assert.ok(after.sessions.some((s) => s.id === LOGIN));
  assert.ok(before.sessions.every((s) => s.id !== LOGIN));

  const first = await sessions.list('dev', 'reviewer', { limit: 1 });
  const second = await sessions.list('dev', 'reviewer', { limit: 1, cursor: first.next_cursor! });
  assert.deepEqual([...first.sessions, ...second.sessions], all.sessions.slice(0, 2));
  assert.equal(all.next_cursor, null);
});

test('pages walk back to the first message without gaps', async () => {
  const sessions = withSessions(fixtures);
  const pages: SessionMessage[][] = [];
  let cursor: string | null | undefined;
  do {
    const page = await sessions.read('dev', 'reviewer', {
      session_id: LOGIN,
      limit: 25,
      cursor: cursor ?? undefined,
    });
    pages.unshift(page.messages);
    cursor = page.next_cursor;
  } while (cursor);
  assert.deepEqual(pages.map((p) => p.length), [10, 25, 25]);
  assert.deepEqual(pages.flat(), fixtures.find((s) => s.id === LOGIN)!.messages);
});

test('a page never passes 40,000 characters', async () => {
  const sessions = withTexts('a'.repeat(30_000), 'b'.repeat(30_000), 'c'.repeat(30_000));
  const page = await sessions.read('dev', 'reviewer', { session_id: 'big', limit: 50 });
  assert.deepEqual(page.messages.map((m) => m.text[0]), ['c']);
  const next = await sessions.read('dev', 'reviewer', { session_id: 'big', limit: 50, cursor: page.next_cursor! });
  assert.deepEqual(next.messages.map((m) => m.text[0]), ['b']);
});

test('many small messages also stop at 40,000 characters', async () => {
  const sessions = withTexts(...Array.from({ length: 20 }, () => 'x'.repeat(5_000)));
  const page = await sessions.read('dev', 'reviewer', { session_id: 'big', limit: 50 });
  assert.deepEqual([page.messages.length, page.next_cursor], [8, '12']);
});

test('one giant message is cut and flagged', async () => {
  const sessions = withTexts('first', 'x'.repeat(90_000));
  const page = await sessions.read('dev', 'reviewer', { session_id: 'big', limit: 50 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0]!.text.length, 40_000);
  assert.equal(page.messages[0]!.truncated, true);
  assert.equal(page.next_cursor, '1');
});

test('a bad cursor is refused', async () => {
  const sessions = withSessions(fixtures);
  for (const cursor of ['abc', '-1', '1.5', '0', '61', '']) {
    await assert.rejects(
      sessions.read('dev', 'reviewer', { session_id: LOGIN, limit: 20, cursor }),
      /invalid_cursor/,
      cursor,
    );
  }
  await assert.rejects(sessions.list('dev', 'reviewer', { limit: 20, cursor: 'abc' }), /invalid_cursor/);
});

test('refuses agents that cannot be reached or have no sessions to share', async () => {
  const sessions = withSessions(fixtures);
  await assert.rejects(sessions.list('reviewer', 'dev', { limit: 20 }), /agent_not_found/);
  await assert.rejects(sessions.list('dev', 'outsider', { limit: 20 }), /not_supported/);
  await assert.rejects(sessions.list('dev', 'closed', { limit: 20 }), /not_supported/);
  await assert.rejects(sessions.read('dev', 'outsider', { session_id: 'x', limit: 20 }), /not_supported/);
});
