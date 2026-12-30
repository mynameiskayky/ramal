import type { Question } from './commands.ts';
import type { Task } from './tasks.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/**
 * Characters that show nothing, or change the order of what is shown. A text with them would not read
 * the way it runs. Emoji may keep the two they are made with.
 */
const HIDDEN =
  /(?!(?<=\p{Extended_Pictographic})\uFE0F)(?!(?<=\p{Extended_Pictographic}\uFE0F?)\u200D(?=\p{Extended_Pictographic}))(?![\n\t ])[\p{C}\p{Z}\p{Variation_Selector}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu;

/** Text written by an agent, safe to put in the page, with nothing hidden in it. */
export function reveal(text: string): string {
  return escape(text.replaceAll('\r\n', '\n')).replace(
    HIDDEN,
    (char) => `<mark title="invisible character">U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}</mark>`,
  );
}

const plural = (count: number, word: string) => `${count.toLocaleString('en')} ${word}${count === 1 ? '' : 's'}`;
const size = (text: string) => `${plural(text.length, 'character')}, ${plural(text.split('\n').length, 'line')}`;

function time(at: number): string {
  const iso = new Date(at).toISOString();
  return `<time datetime="${iso}">${iso.slice(0, 16).replace('T', ' ')} UTC</time>`;
}

const line = (from: string, to: string) =>
  `<span class="end">${escape(from)}</span><span class="wire" role="img" aria-label="to"></span><span class="end">${escape(to)}</span>`;

const layout = (title: string, body: string, version = '') => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/page.css">
<link rel="icon" href="data:,">
</head>
<body data-version="${version}">
${body}
</body>
</html>`;

export function loginPage(problem = ''): string {
  return layout(
    'Sign in · Ramal',
    `<main class="login">
<h1>Ramal</h1>
${problem && `<p class="notice" role="alert">${escape(problem)}</p>`}
<p>To get a code, run this in the hub folder:</p>
<pre class="shell">npm run -s admin -- login</pre>
<form method="post" action="/login">
<label for="code">Code</label>
<input id="code" name="code" required autofocus autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX">
<button class="yes">Sign in</button>
</form>
</main>`,
  );
}

const buttons = (kind: 'task' | 'command', id: string, yes: string) => `<form method="post" action="/decide" class="answer">
<input type="hidden" name="kind" value="${kind}">
<input type="hidden" name="id" value="${escape(id)}">
<button class="yes" name="choice" value="approve">${escape(yes)}</button>
<button class="no" name="choice" value="deny">Deny</button>
</form>`;

function taskCard(task: Task): string {
  const place = task.reply_to === null ? '' : ` · task ${task.hop} of at most 6 in this conversation`;
  return `<li class="card">
<h2>${line(task.from, task.to)}</h2>
<p class="meta">Task sent ${time(task.created_at)} · ${size(task.text)}${place}</p>
<div class="text">${reveal(task.text)}</div>
${buttons('task', task.id, `Approve for ${task.to}`)}
</li>`;
}

function commandCard({ id, task, command, description, expires_at }: Question): string {
  return `<li class="card command">
<h2><span class="end">${escape(task.to)}</span> stopped before running a command</h2>
<p class="meta">While working on a task from ${escape(task.from)} · ${size(command)}${expires_at === null ? '' : ` · no answer by ${time(Date.parse(expires_at))} means no`}</p>
${description && `<p>Why it stopped: ${reveal(description)}</p>`}
<div class="text code" dir="ltr">${reveal(command)}</div>
<details><summary>Show the task</summary><div class="text">${reveal(task.text)}</div></details>
${buttons('command', id, 'Run it once')}
</li>`;
}

function outcome({ status, to, approved_at, result }: Task): string {
  if (status === 'pending') return `Approved, waiting for ${escape(to)}`;
  if (status === 'in_progress') return 'Working on it';
  if (status === 'done') return 'Done';
  if (approved_at !== null) return 'Failed';
  return result?.startsWith('denied:') ? 'You denied it' : 'Never started';
}

export function decisionsPage(view: {
  tasks: Task[];
  commands: Question[];
  recent: Task[];
  version: string;
  notice: string;
}): string {
  const { tasks, commands, recent, version, notice } = view;
  const total = tasks.length + commands.length;
  // Commands first: an agent is stopped in the middle of its work, and its question has a short deadline.
  const cards = [...commands.map(commandCard), ...tasks.map(taskCard)].join('\n');
  const rows = recent
    .map((task) => `<tr><td>${line(task.from, task.to)}</td><td>${outcome(task)}${task.approved_by === 'trust' ? ' <small>trusted pair</small>' : ''}</td><td>${time(task.updated_at)}</td></tr>`)
    .join('\n');
  return layout(
    `${total ? `(${total}) ` : ''}Ramal`,
    `<header><strong>Ramal</strong><form method="post" action="/logout"><button class="plain">Sign out</button></form></header>
<main>
${notice && `<p class="notice" role="alert">${escape(notice)}</p>`}
<h1>${total ? `Waiting for you: ${total}` : 'Nothing is waiting for you'}</h1>
${total ? `<ul class="cards">${cards}</ul>` : '<p class="meta">New requests show up here by themselves.</p>'}
${rows && `<h2 class="section">Latest tasks</h2><table><thead><tr><th>Between</th><th>Now</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table>`}
</main>
<p id="changed" role="status" hidden><a href="/">The list changed. Show it</a></p>
<script src="/page.js"></script>`,
    version,
  );
}

/** Never moves what is on the screen while a decision is open: a click must hit what was read. */
export const SCRIPT = `
for (const time of document.querySelectorAll('time')) {
  time.textContent = new Date(time.dateTime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}
const shown = document.body.dataset.version;
const deciding = document.querySelector('.cards') !== null;
setInterval(async () => {
  const response = await fetch('/state').catch(() => null);
  if (!response) return;
  if (response.status === 401) return location.assign('/login');
  if (!response.ok) return;
  const { version } = await response.json();
  if (version !== shown && !deciding) return location.assign('/');
  document.getElementById('changed').hidden = version === shown;
}, 3000);
`;

export const STYLE = `
:root {
  color-scheme: light dark;
  --paper: light-dark(#f6f7f5, #151817);
  --card: light-dark(#fff, #1e2220);
  --ink: light-dark(#17201c, #e8ece9);
  --soft: light-dark(#5a6660, #9aa69f);
  --edge: light-dark(#d6dcd8, #343b37);
  --yes: light-dark(#0b6b45, #2f9e6c);
  --on-yes: light-dark(#fff, #06150e);
  --alert: light-dark(#8a4b00, #f0b35c);
  --mark: light-dark(#ffd9d4, #6b231b);
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
header, main { max-width: 46rem; margin: 0 auto; padding: 1rem; }
header { display: flex; justify-content: space-between; align-items: center; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 1rem 0; }
h2 { font-size: 1.125rem; margin: 0; }
h2.section { margin: 2.5rem 0 .5rem; }
.meta, small, th { color: var(--soft); font-size: .875rem; }
.meta { margin: .25rem 0 .75rem; }
.cards { list-style: none; margin: 0; padding: 0; display: grid; gap: 1rem; }
.card { background: var(--card); border: 1px solid var(--edge); border-radius: .75rem; padding: 1.25rem; }
.card.command { border-color: var(--alert); }
.end { overflow-wrap: anywhere; }
.wire { display: inline-block; width: 2.25rem; height: .625rem; margin: 0 .5rem; vertical-align: middle; background: var(--yes);
  clip-path: polygon(0 40%, 75% 40%, 75% 0, 100% 50%, 75% 100%, 75% 60%, 0 60%); }
.text { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--paper); border-radius: .5rem; padding: .875rem 1rem; }
.code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: .9375rem; unicode-bidi: bidi-override; }
mark { background: var(--mark); color: inherit; border-radius: .25rem; padding: 0 .25rem; font: .8em ui-monospace, Menlo, monospace; }
details { margin-top: .75rem; }
summary { cursor: pointer; color: var(--soft); margin-bottom: .5rem; }
.answer { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1rem; }
button { font: inherit; font-weight: 600; min-height: 2.75rem; padding: 0 1.25rem; border-radius: .5rem; border: 1px solid var(--edge); background: transparent; color: inherit; cursor: pointer; }
button.yes { background: var(--yes); border-color: var(--yes); color: var(--on-yes); }
button.plain { border: 0; font-weight: 400; color: var(--soft); padding: 0 .5rem; }
button:hover { filter: brightness(1.1); }
:focus-visible { outline: 3px solid var(--yes); outline-offset: 2px; }
.notice { border-left: 4px solid var(--alert); background: var(--card); padding: .75rem 1rem; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: .5rem .5rem .5rem 0; border-top: 1px solid var(--edge); vertical-align: top; }
th { border: 0; font-weight: 400; }
.login { max-width: 26rem; padding-top: 12vh; }
.shell { background: var(--card); border: 1px solid var(--edge); border-radius: .5rem; padding: .75rem 1rem; overflow-x: auto; }
.login form { display: grid; gap: .5rem; }
input { font: 1.25rem ui-monospace, Menlo, monospace; min-height: 2.75rem; padding: 0 .75rem; border: 1px solid var(--soft); border-radius: .5rem; background: var(--card); color: inherit; width: 100%; }
#changed { position: sticky; bottom: 1rem; width: fit-content; margin: 1rem auto; }
#changed a { display: block; background: var(--ink); color: var(--paper); border-radius: .5rem; padding: .75rem 1.25rem; font-weight: 600; text-decoration: none; }
`;
