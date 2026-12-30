import { chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Agents, type Capability } from './agents.ts';
import { Connectors } from './connectors.ts';
import { openSqlite, type Sql } from './db.ts';
import { HubError } from './errors.ts';
import { Owner } from './owner.ts';
import { Tasks } from './tasks.ts';

const USAGE = `Usage: npm run -s admin -- <command>

  connector add <id>        create a connector and print its token
  connector renew <id>      replace its token
  connector revoke <id>     its token stops working

  agent add <id> --description <text> [--receives] [--shares] [--connector <id>]
                            create an agent and print its token
  agent renew <id>          replace its token. If it leaked, revoke first
  agent revoke <id>         its token stops working and its waiting tasks are cancelled

  allow <from> <to> [--both]   let one agent see and reach another
  deny <from> <to> [--both]    take that back and cancel its waiting tasks
  trust <from> <to> [--both]   its new tasks start without your approval
  untrust <from> <to> [--both] new tasks wait for your approval again
  login                        print a code to open the approval page
  list                         show agents, connectors and who reaches whom

The database is the file in RAMAL_DB, or ramal.sqlite in this folder.`;

export const databasePath = () => process.env.RAMAL_DB || 'ramal.sqlite';

/** Opens the database file and keeps other users of this computer out of it. */
export function openDatabase(path = databasePath()): Sql {
  const sql = openSqlite(path);
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      chmodSync(path + suffix, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return sql;
}

/** Returns what goes to stdout. A new token is always alone there, so it can go straight to a variable. */
function run(sql: Sql, argv: string[]): string {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      description: { type: 'string' },
      connector: { type: 'string' },
      receives: { type: 'boolean', default: false },
      shares: { type: 'boolean', default: false },
      both: { type: 'boolean', default: false },
    },
  });
  const agents = new Agents(sql);
  const connectors = new Connectors(sql);
  const tasks = new Tasks(sql, agents);
  const [first, second, third, ...extra] = positionals;
  const usage = new HubError('invalid_input', `I do not know this command.\n\n${USAGE}`);
  if (extra.length) throw usage;

  if (first === 'list' && !second) return list(sql, agents, connectors);

  if (first === 'login' && !second) return new Owner(sql).newCode();

  if ((first === 'trust' || first === 'untrust') && second && third) {
    const pairs = values.both ? [[second, third], [third, second]] : [[second, third]];
    return sql.transaction(() => {
      for (const [from, to] of pairs) {
        if (agents.setTrust(from!, to!, first === 'trust')) continue;
        throw new HubError('invalid_input', `"${from}" cannot reach "${to}", so nothing changed. First: allow ${from} ${to}`);
      }
      return '';
    });
  }

  if ((first === 'allow' || first === 'deny') && second && third) {
    const pairs = values.both ? [[second, third], [third, second]] : [[second, third]];
    return sql.transaction(() => {
      if (first === 'allow') {
        for (const [from, to] of pairs) agents.allow(from!, to!);
        return '';
      }
      const removed = pairs.filter(([from, to]) => agents.deny(from!, to!));
      if (!removed.length) {
        throw new HubError('invalid_input', `"${second}" could not reach "${third}", so nothing changed. See the ids with: list`);
      }
      return describe(removed.map(([from, to]) => tasks.cancelWaiting(from!, to)));
    });
  }

  if (first === 'connector' && third) {
    if (second === 'add') return connectors.add(third);
    if (second === 'renew') return connectors.renew(third);
    if (second === 'revoke') return connectors.revoke(third), '';
  }

  if (first === 'agent' && third) {
    if (second === 'renew') return agents.renew(third);
    if (second === 'revoke') {
      return sql.transaction(() => {
        agents.revoke(third);
        return describe([tasks.cancelWaiting(third)]);
      });
    }
    if (second === 'add') {
      const { description, connector = null } = values;
      if (!description) throw new HubError('invalid_input', 'an agent needs --description, so others know what it does.');
      if (connector !== null && !connectors.exists(connector)) {
        throw new HubError('invalid_input', `there is no connector "${connector}". Create it with: connector add ${connector}`);
      }
      const capabilities: Capability[] = [];
      if (values.receives) capabilities.push('receive_tasks');
      if (values.shares) capabilities.push('share_sessions');
      return agents.add({ id: third, description, capabilities }, connector);
    }
  }
  throw usage;
}

function describe(parts: { cancelled: number; running: number }[]): string {
  const cancelled = parts.reduce((sum, part) => sum + part.cancelled, 0);
  const running = parts.reduce((sum, part) => sum + part.running, 0);
  const lines: string[] = [];
  if (cancelled) lines.push(`Waiting tasks cancelled: ${cancelled}.`);
  if (running) lines.push(`Tasks that had already started: ${running}. They were NOT stopped. Stop them in the agent itself.`);
  return lines.join('\n');
}

function list(sql: Sql, agents: Agents, connectors: Connectors): string {
  const lines = ['Agents'];
  for (const { id, description, capabilities } of agents.all()) {
    const details = [...capabilities, `connector: ${agents.connectorOf(id) ?? 'none'}`].join(', ');
    lines.push(`  ${id}  ${description} (${details})`);
  }
  lines.push('', 'Connectors', ...connectors.all().map((id) => `  ${id}`));
  lines.push('', 'Who reaches whom');
  for (const { from_agent, to_agent, trusted } of sql.run('SELECT * FROM links ORDER BY from_agent, to_agent')) {
    lines.push(`  ${from_agent} -> ${to_agent}  ${trusted ? '(trusted: no approval)' : '(each task waits for your approval)'}`);
  }
  return lines.join('\n');
}

if (import.meta.main) {
  try {
    const output = run(openDatabase(), process.argv.slice(2));
    if (output) console.log(output);
  } catch (error) {
    const known = error instanceof HubError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
    if (!known) throw error;
    console.error((error as Error).message.replace(/^invalid_input: /, ''));
    process.exitCode = 1;
  }
}
