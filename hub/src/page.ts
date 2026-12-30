import { createHash } from 'node:crypto';
import type { Commands } from './commands.ts';
import type { Owner } from './owner.ts';
import { decisions, SCRIPT, SHELL, STYLE } from './page-view.ts';
import type { Tasks } from './tasks.ts';

const MAX_FORM_BYTES = 4 * 1024;
const RECENT = 15;

/**
 * The session travels in this header and never in a cookie: a browser sends the cookies of 127.0.0.1 to
 * every port, so any other local server would receive them.
 */
const SESSION_HEADER = 'x-ramal-owner';

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

const FILES: Record<string, [body: string, type: string]> = {
  'GET /': [SHELL, 'text/html'],
  'GET /page.js': [SCRIPT, 'text/javascript'],
  'GET /page.css': [STYLE, 'text/css'],
};

interface PageServices {
  owner: Owner;
  tasks: Tasks;
  commands: Commands;
}

/** The page where the owner decides. Returns null for any path that is not part of it. */
export function createPage({ owner, tasks, commands }: PageServices) {
  /** The version changes with the open decisions. Without any, it also follows the latest tasks. */
  function state(seen: string | null) {
    const open = { tasks: tasks.awaitingApproval(), commands: commands.waiting() };
    const recent = tasks.recent(RECENT);
    const ids = [...open.tasks, ...open.commands].map(({ id }) => id);
    const shown = ids.length ? ids : recent.map(({ id, status }) => `${id} ${status}`);
    const version = createHash('sha256').update(shown.join()).digest('base64url').slice(0, 16);
    if (version === seen) return { version };
    return { version, waiting: ids.length, html: decisions({ ...open, recent }) };
  }

  function decide(form: URLSearchParams): Response {
    const [kind, id, choice] = ['kind', 'id', 'choice'].map((name) => form.get(name) ?? '') as [string, string, string];
    if (choice !== 'approve' && choice !== 'deny') return problem('Nothing was decided: the answer was not complete.', 400);
    const approved = choice === 'approve';
    const counted = kind === 'task' ? tasks.decide(id, approved) : kind === 'command' && commands.decide(id, approved ? 'once' : 'deny');
    return counted ? json({}) : problem('That request is no longer open, so your answer changed nothing.', 409);
  }

  async function answer(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const file = FILES[route];
    if (file) return new Response(file[0], { headers: { ...HEADERS, 'content-type': `${file[1]}; charset=utf-8` } });
    if (!['GET /state', 'POST /login', 'POST /logout', 'POST /decide'].includes(route)) return null;

    if (request.method === 'POST' && request.headers.get('origin') !== url.origin) {
      return problem('This came from another page, so it was refused.', 403);
    }
    if (route === 'POST /login') {
      const session = owner.signIn((await readForm(request)).get('code') ?? '');
      return session ? json({ session }) : problem('This code is wrong or too old. Get a new one.', 401);
    }
    const session = request.headers.get(SESSION_HEADER) ?? '';
    if (!owner.isSignedIn(session)) return problem('Sign in first.', 401);
    if (route === 'GET /state') return json(state(url.searchParams.get('seen')));
    if (route === 'POST /decide') return decide(await readForm(request));
    owner.signOut(session);
    return json({});
  }

  return async (request: Request): Promise<Response | null> => {
    try {
      return await answer(request);
    } catch (error) {
      // Such as a database locked for too long. Every change is a single statement, so none was half done.
      console.error(`[ramal] the page failed: ${error instanceof Error ? error.constructor.name : typeof error}`);
      return problem('The hub could not do that now, so nothing changed. Try again.', 503);
    }
  };
}

const json = (body: object, status = 200) => Response.json(body, { status, headers: HEADERS });
const problem = (text: string, status: number) => json({ problem: text }, status);

async function readForm(request: Request): Promise<URLSearchParams> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_FORM_BYTES) return new URLSearchParams();
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
