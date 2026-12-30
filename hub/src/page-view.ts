import type { Question } from './commands.ts';
import type { Task } from './tasks.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/**
 * Characters that show nothing, or change the order of what is shown. A text with them would not read
 * the way it runs. Emoji may keep the two they are made with.
 */
const HIDDEN =
  /(?!(?<=\p{Extended_Pictographic})\uFE0F)(?!(?<=\p{Extended_Pictographic}\uFE0F?)\u200D(?=\p{Extended_Pictographic}))(?![\n\t ])[\p{C}\p{Z}\p{Variation_Selector}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\u{13441}\u{13442}\u{16FE4}\u{1D159}]/gu;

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

/** The same for everyone, signed in or not. What waits for a decision comes later, through /state. */
export const SHELL = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ramal</title>
<link rel="stylesheet" href="/page.css">
<link rel="icon" href="data:,">
</head>
<body>
<noscript><p class="notice">This page needs JavaScript.</p></noscript>
<p id="notice" class="notice" role="alert" hidden></p>
<main id="login" class="login" hidden>
<h1>Ramal</h1>
<p>To get a code, run this in the hub folder:</p>
<pre class="shell">npm run -s admin -- login</pre>
<form id="sign-in">
<label for="code">Code</label>
<input id="code" name="code" required autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX">
<button class="yes">Sign in</button>
</form>
</main>
<div id="app" hidden>
<header><strong>Ramal</strong><button id="sign-out" class="plain">Sign out</button></header>
<main id="decisions"></main>
</div>
<p id="changed" role="status" hidden><button class="yes">The list changed. Show it</button></p>
<script src="/page.js"></script>
</body>
</html>`;

const buttons = (kind: 'task' | 'command', id: string, yes: string) => `<div class="answer" data-kind="${kind}" data-id="${escape(id)}">
<button class="yes" value="approve" disabled>${escape(yes)}</button>
<button class="no" value="deny" disabled>Deny</button>
</div>`;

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
<p class="meta">While working on a task from ${escape(task.from)} · ${size(command)}${expires_at === null ? '' : ` · no answer by ${time(expires_at)} means no`}</p>
${description && `<p>Why it stopped: ${reveal(description)}</p>`}
<div class="text code" dir="ltr">${reveal(command)}</div>
<details><summary>Show the task</summary><div class="text">${reveal(task.text)}</div></details>
${buttons('command', id, 'Run it once')}
</li>`;
}

const ENDINGS: Record<string, string> = {
  denied: 'You denied it',
  expired: 'Never started',
  cancelled: 'Never started',
  timed_out: 'Took too long',
};

function outcome({ status, to, end_reason }: Task): string {
  if (status === 'pending') return `Approved, waiting for ${escape(to)}`;
  if (status === 'in_progress') return 'Working on it';
  if (status === 'done') return 'Done';
  return ENDINGS[end_reason ?? ''] ?? 'Failed';
}

export function decisions({ tasks, commands, recent }: { tasks: Task[]; commands: Question[]; recent: Task[] }): string {
  const total = tasks.length + commands.length;
  // Commands first: an agent is stopped in the middle of its work, and its question has a short deadline.
  const cards = [...commands.map(commandCard), ...tasks.map(taskCard)].join('\n');
  const rows = recent
    .map((task) => `<tr><td>${line(task.from, task.to)}</td><td>${outcome(task)}${task.approved_by === 'trust' ? ' <small>trusted pair</small>' : ''}</td><td>${time(task.updated_at)}</td></tr>`)
    .join('\n');
  return `<h1 tabindex="-1">${total ? `Waiting for you: ${total}` : 'Nothing is waiting for you'}</h1>
${total ? `<ul class="cards">${cards}</ul>` : '<p class="meta">New requests show up here by themselves.</p>'}
${rows && `<h2 class="section">Latest tasks</h2><table><thead><tr><th>Between</th><th>Now</th><th>Since</th></tr></thead><tbody>${rows}</tbody></table>`}`;
}

/**
 * Two rules protect the click. While a decision is open, what is on the screen never moves by itself. And
 * buttons only work a moment after they show up or the window gets the focus, so the second half of a
 * double click, or a click meant for another window, approves nothing.
 */
export const SCRIPT = `
const LOCK_MS = 1000;
const KEY = 'ramal-owner';
const $ = (id) => document.getElementById(id);
let version = '';
let unlocking;
let latest = 0;
let loading = 0;

function lock() {
  const buttons = document.querySelectorAll('.answer button');
  for (const button of buttons) button.disabled = true;
  clearTimeout(unlocking);
  unlocking = setTimeout(() => { for (const button of buttons) button.disabled = false; }, LOCK_MS);
}

function notice(text = '') {
  $('notice').textContent = text;
  $('notice').hidden = text === '';
}

async function call(path, form) {
  const headers = { 'x-ramal-owner': localStorage.getItem(KEY) ?? '' };
  const options = form ? { method: 'POST', headers, body: new URLSearchParams(form) } : { headers };
  try {
    const response = await fetch(path, options);
    return { status: response.status, ...(await response.json()) };
  } catch {
    return { status: 0, problem: 'The hub is not answering, so this may not have been counted. Check the list when it is back.' };
  }
}

function showLogin() {
  localStorage.removeItem(KEY);
  version = '';
  $('decisions').textContent = '';
  $('app').hidden = $('changed').hidden = true;
  $('login').hidden = false;
  document.title = 'Sign in · Ramal';
  $('code').focus();
}

/** With force, shows the current list even while a decision is open. */
async function refresh(force = false) {
  if (!force && loading) return;
  const mine = ++latest;
  loading += 1;
  const state = await call('/state' + (force ? '' : '?seen=' + version));
  loading -= 1;
  if (mine !== latest) return; // a newer list was asked for
  if (state.status === 401) return $('login').hidden && showLogin();
  if (state.status !== 200) return;
  const changed = state.html !== undefined;
  if (!force && document.querySelector('.cards')) return void ($('changed').hidden = !changed);
  if (!changed) return;
  version = state.version;
  $('decisions').innerHTML = state.html;
  for (const time of document.querySelectorAll('time')) {
    time.textContent = new Date(time.dateTime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
  }
  document.title = (state.waiting ? '(' + state.waiting + ') ' : '') + 'Ramal';
  $('login').hidden = $('changed').hidden = true;
  $('app').hidden = false;
  lock();
  if (force) document.querySelector('h1[tabindex]').focus();
}

$('sign-in').addEventListener('submit', async (event) => {
  event.preventDefault();
  const answer = await call('/login', { code: $('code').value });
  notice(answer.problem);
  if (!answer.session) return;
  $('code').value = '';
  localStorage.setItem(KEY, answer.session);
  refresh(true);
});
$('sign-out').addEventListener('click', async () => {
  const answer = await call('/logout', {});
  notice(answer.status === 200 || answer.status === 401 ? '' : answer.problem);
  showLogin();
});
$('changed').addEventListener('click', () => { notice(); refresh(true); });
$('decisions').addEventListener('click', async ({ target }) => {
  const answer = target.closest('.answer');
  if (!answer || target.tagName !== 'BUTTON') return;
  clearTimeout(unlocking);
  for (const button of document.querySelectorAll('.answer button')) button.disabled = true;
  const { kind, id } = answer.dataset;
  const result = await call('/decide', { kind, id, choice: target.value });
  notice(result.problem);
  await refresh(true);
  lock();
});
window.addEventListener('focus', lock);
refresh();
setInterval(refresh, 3000);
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
button:disabled { opacity: .55; cursor: default; }
button:hover:enabled { filter: brightness(1.1); }
:focus-visible { outline: 3px solid var(--yes); outline-offset: 2px; }
.notice { border-left: 4px solid var(--alert); background: var(--card); padding: .75rem 1rem; }
#notice { max-width: 44rem; margin: 1rem auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: .5rem .5rem .5rem 0; border-top: 1px solid var(--edge); vertical-align: top; }
th { border: 0; font-weight: 400; }
.login { max-width: 26rem; padding-top: 12vh; }
.shell { background: var(--card); border: 1px solid var(--edge); border-radius: .5rem; padding: .75rem 1rem; overflow-x: auto; }
.login form { display: grid; gap: .5rem; }
input { font: 1.25rem ui-monospace, Menlo, monospace; min-height: 2.75rem; padding: 0 .75rem; border: 1px solid var(--soft); border-radius: .5rem; background: var(--card); color: inherit; width: 100%; }
#changed { position: sticky; bottom: 1rem; width: fit-content; margin: 1rem auto; }
[hidden] { display: none !important; }
`;
