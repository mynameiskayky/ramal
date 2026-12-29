import { chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Agents, type Capability } from './agents.ts';
import { Connectors } from './connectors.ts';
import { openSqlite, type Sql } from './db.ts';
import { HubError } from './errors.ts';

const USAGE = `Usage: npm run -s admin -- <command>

  connector add <id>        create a connector and print its token
  connector renew <id>      replace its token
  connector revoke <id>     its token stops working

  agent add <id> --description <text> [--receives] [--shares] [--connector <id>]
                            create an agent and print its token
  agent renew <id>          replace its token
  agent revoke <id>         its token stops working

  allow <from> <to> [--both]   let one agent see and reach another
  deny <from> <to> [--both]    take that back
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
  const [first, second, third, ...extra] = positionals;
  const usage = new HubError('invalid_input', `I do not know this command.\n\n${USAGE}`);
  if (extra.length) throw usage;

  if (first === 'list' && !second) return list(sql, agents, connectors);

  if ((first === 'allow' || first === 'deny') && second && third) {
    const pairs = values.both ? [[second, third], [third, second]] : [[second, third]];
    sql.transaction(() => {
      for (const [from, to] of pairs) agents[first](from!, to!);
    });
    return '';
  }

  if (first === 'connector' && third) {
    if (second === 'add') return connectors.add(third);
    if (second === 'renew') return connectors.renew(third);
    if (second === 'revoke') return connectors.revoke(third), '';
  }

  if (first === 'agent' && third) {
    if (second === 'renew') return agents.renew(third);
    if (second === 'revoke') return agents.revoke(third), '';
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

function list(sql: Sql, agents: Agents, connectors: Connectors): string {
  const lines = ['Agents'];
  for (const { id, description, capabilities } of agents.all()) {
    const details = [...capabilities, `connector: ${agents.connectorOf(id) ?? 'none'}`].join(', ');
    lines.push(`  ${id}  ${description} (${details})`);
  }
  lines.push('', 'Connectors', ...connectors.all().map((id) => `  ${id}`));
  lines.push('', 'Who reaches whom');
  for (const { from_agent, to_agent } of sql.run('SELECT * FROM links ORDER BY from_agent, to_agent')) {
    lines.push(`  ${from_agent} -> ${to_agent}`);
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
