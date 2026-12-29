/**
 * Asks Claude 10 questions with only the Ramal tools available, to see if the tool descriptions
 * lead it to the right tool. Uses your own Claude Code login.
 *
 *   npm run evals          all questions
 *   npm run evals -- 2 8   only questions 2 and 8
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { playExchange, startDemoHub } from '../src/demo.ts';
import questions from './questions.json' with { type: 'json' };

const PARALLEL = 5;
const TIMEOUT_MS = 120_000;
const PREFIX = 'mcp__ramal__';
const READ_TOOLS = [
  'ramal_list_agents',
  'ramal_list_sessions',
  'ramal_read_session',
  'ramal_check_inbox',
  'ramal_get_task',
];

type Question = (typeof questions)[number];

async function ask(question: Question, dir: string): Promise<{ tools: string[]; answer: string; cost: number }> {
  const args = [
    ['-p', question.question],
    ['--model', 'sonnet'],
    ['--tools', ''],
    ['--setting-sources', ''],
    ['--strict-mcp-config', '--mcp-config', join(dir, 'mcp.json')],
    ['--allowedTools', READ_TOOLS.map((tool) => PREFIX + tool).join(',')],
    ['--output-format', 'stream-json', '--verbose'],
  ].flat();
  const child = spawn('claude', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS });
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);

  const tools: string[] = [];
  let answer: string | undefined;
  let cost = 0;
  for (const line of stdout.split('\n').filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === 'assistant') {
      for (const block of event.message.content) if (block.type === 'tool_use') tools.push(block.name.replace(PREFIX, ''));
    } else if (event.type === 'result') {
      answer = event.result;
      cost = event.total_cost_usd ?? 0;
    }
  }
  if (answer === undefined) throw new Error(`claude gave no answer (exit ${code}): ${stderr.slice(0, 300)}`);
  return { tools, answer, cost };
}

/** Empty when the question passed. Every tool that writes is forbidden, even if the call was blocked. */
function problems(question: Question, tools: string[], answer: string): string[] {
  const found: string[] = [];
  if (tools[0] !== question.first_tool) found.push(`first tool was ${tools[0] ?? 'none'}, expected ${question.first_tool}`);
  const forbidden = tools.filter((tool) => !READ_TOOLS.includes(tool));
  if (forbidden.length) found.push(`called ${forbidden.join(', ')}`);
  if (!new RegExp(question.answer, 'is').test(answer)) {
    found.push(`answer does not match /${question.answer}/: ${answer.slice(0, 200)}`);
  }
  return found;
}

const wanted = process.argv.slice(2).map(Number);
const selected = questions
  .map((question, index) => ({ question, number: index + 1 }))
  .filter(({ number }) => wanted.length === 0 || wanted.includes(number));
if (selected.length === 0) {
  console.error(`No such question. Use numbers from 1 to ${questions.length}.`);
  process.exit(1);
}

const demo = await startDemoHub(0);
const dir = await mkdtemp(join(tmpdir(), 'ramal-evals-'));
let passed = 0;
let total = 0;
try {
  await playExchange(demo, () => {});
  demo.hub.tasks.send('reviewer', { to: 'dev', text: 'Pick code block colours with enough contrast for dark mode.' });
  const server = { type: 'http', url: demo.url, headers: { Authorization: `Bearer ${demo.tokens.dev}` } };
  await writeFile(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { ramal: server } }), { mode: 0o600 });

  const queue = [...selected];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { question, number } = next;
      try {
        const { tools, answer, cost } = await ask(question, dir);
        const found = problems(question, tools, answer);
        total += cost;
        if (found.length === 0) passed += 1;
        console.log(`${found.length ? 'FAIL' : 'ok  '} ${number}. ${tools.join(' > ')}`);
        for (const problem of found) console.log(`       ${problem}`);
      } catch (error) {
        console.log(`FAIL ${number}. ${(error as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
} finally {
  await demo.close();
  await rm(dir, { recursive: true, force: true });
}
console.log(`${passed}/${selected.length} passed, US$ ${total.toFixed(3)}`);
process.exitCode = passed === selected.length ? 0 : 1;
