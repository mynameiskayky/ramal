import { createHash } from 'node:crypto';
import type { Commands } from './commands.ts';
import { SESSION_MS, type Owner } from './owner.ts';
import { decisionsPage, loginPage, SCRIPT, STYLE } from './page-view.ts';
import type { Tasks } from './tasks.ts';

const MAX_FORM_BYTES = 4 * 1024;
const RECENT = 15;

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  // "no-referrer" would make browsers hide the Origin of our own forms.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

interface PageServices {
  owner: Owner;
  tasks: Tasks;
  commands: Commands;
}

/** The page where the owner decides. Returns null for any path that is not part of it. */
export function createPage({ owner, tasks, commands }: PageServices) {
  const waiting = () => ({ tasks: tasks.awaitingApproval(), commands: commands.waiting() });

  /** Changes whenever the open decisions do. Without any, it also follows the latest tasks. */
  const versionOf = (open: ReturnType<typeof waiting>) => {
    const ids = [...open.tasks, ...open.commands].map(({ id }) => id);
    const seen = ids.length ? ids : tasks.recent(RECENT).map(({ id, status }) => `${id} ${status}`);
    return createHash('sha256').update(seen.join()).digest('base64url').slice(0, 16);
  };

  const show = (notice = '', status = 200) => {
    const open = waiting();
    return html(decisionsPage({ ...open, recent: tasks.recent(RECENT), version: versionOf(open), notice }), status);
  };

  async function signIn(request: Request, cookie: string): Promise<Response> {
    const session = owner.signIn((await readForm(request)).get('code') ?? '');
    if (!session) return html(loginPage('This code is wrong or too old. Get a new one.'), 401);
    return redirect('/', `${cookie}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}`);
  }

  async function decide(request: Request): Promise<Response> {
    const form = await readForm(request);
    const [kind, id, choice] = ['kind', 'id', 'choice'].map((name) => form.get(name) ?? '') as [string, string, string];
    if (choice !== 'approve' && choice !== 'deny') return show('Nothing was decided: the form was not complete.', 400);
    const approved = choice === 'approve';
    const counted = kind === 'task' ? tasks.decide(id, approved) : kind === 'command' && commands.decide(id, approved ? 'once' : 'deny');
    return counted ? redirect('/') : show('That request is no longer open, so your answer changed nothing.', 409);
  }

  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /page.js') return file(SCRIPT, 'text/javascript');
    if (route === 'GET /page.css') return file(STYLE, 'text/css');
    if (!['GET /', 'GET /state', 'GET /login', 'POST /login', 'POST /logout', 'POST /decide'].includes(route)) return null;

    // Cookies do not tell ports apart, so another program on this computer could post here with ours.
    if (request.method === 'POST' && request.headers.get('origin') !== url.origin) {
      return html(loginPage('This form came from another page, so it was refused.'), 403);
    }
    const cookie = `ramal_owner_${url.port || 'default'}`;
    if (route === 'POST /login') return signIn(request, cookie);

    const session = readCookie(request, cookie);
    const signedIn = session !== null && owner.isSignedIn(session);
    if (route === 'GET /login') return signedIn ? redirect('/') : html(loginPage());
    if (!signedIn) return route === 'GET /' ? redirect('/login') : html(loginPage('Sign in first.'), 401);

    if (route === 'POST /logout') {
      owner.signOut(session);
      return redirect('/login', `${cookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    }
    if (route === 'POST /decide') return decide(request);
    if (route === 'GET /state') {
      const open = waiting();
      return Response.json({ version: versionOf(open) }, { headers: HEADERS });
    }
    return show();
  };
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } });

const file = (body: string, type: string) =>
  new Response(body, { headers: { ...HEADERS, 'content-type': `${type}; charset=utf-8` } });

const redirect = (location: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { ...HEADERS, location, ...(cookie && { 'set-cookie': cookie }) } });

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, value] = part.trim().split('=');
    if (key === name && value) return value;
  }
  return null;
}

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
