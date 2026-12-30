import * as z from 'zod/v4';
import { MAX_PAGE_CHARS, type SessionList, type SessionPage } from './sessions.ts';

/** What hub and connector say to each other. Raise this number when an old connector would misread it. */
export const CONTRACT = 1;

const contract = z.literal(CONTRACT);
const id = z.string().min(1).max(200);
const nextCursor = z.string().min(1).max(2_000).nullable();
const time = z.iso.datetime();
/** Names one computer. It stays the same when the connector restarts. */
const instance = z.string().regex(/^[0-9a-f]{32}$/);

const session = z.object({
  id,
  title: z.string().max(500),
  started_at: time,
  last_active_at: time,
  message_count: z.number().int().nonnegative(),
});

export const sessionList: z.ZodType<SessionList> = z.object({
  sessions: z.array(session).max(50),
  next_cursor: nextCursor,
});

export const sessionPage: z.ZodType<SessionPage> = z
  .object({
    session,
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant', 'tool']),
          text: z.string(),
          at: time,
          truncated: z.literal(true).optional(),
        }),
      )
      .max(50),
    next_cursor: nextCursor,
  })
  .refine(({ messages }) => messages.reduce((sum, { text }) => sum + text.length, 0) <= MAX_PAGE_CHARS, {
    message: `messages must not pass ${MAX_PAGE_CHARS} characters`,
  });

/** Why a connector could not answer. The hub writes the text agents see, so no local detail leaks. */
export const ANSWER_ERRORS = ['agent_offline', 'session_not_found', 'invalid_cursor', 'internal_error'] as const;
export type AnswerError = (typeof ANSWER_ERRORS)[number];

export const requests = {
  hello: z.strictObject({ contract }),
  /** `busy`: tasks this connector already holds, so they are not handed over again. `room`: how many more it takes. */
  poll: z.strictObject({ contract, instance, busy: z.array(id).max(1_000), room: z.number().int().min(0).max(20) }),
  answer: z.union([
    z.strictObject({ contract, request_id: id, ok: z.unknown() }),
    z.strictObject({ contract, request_id: id, error: z.enum(ANSWER_ERRORS) }),
  ]),
  task: z.strictObject({
    contract,
    instance,
    task_id: id,
    action: z.enum(['accept', 'done', 'fail']),
    text: z.string().max(20_000).optional(),
  }),
  /** A command the agent stopped at. The call stays open until the owner answers, and is repeated until then. */
  approval: z.strictObject({
    contract,
    instance,
    task_id: id,
    prompt_id: id,
    command: z.string().min(1).max(20_000),
    description: z.string().max(1_000),
    /** How long the agent will wait. A duration, because the two computers may disagree about the time. */
    expires_in_s: z.number().int().min(0).max(30 * 24 * 60 * 60).nullable(),
  }),
  wait: z.strictObject({ contract }),
};

export const responses = {
  hello: z.strictObject({ contract, connector_id: id, agents: z.array(id) }),
  poll: z.strictObject({
    requests: z.array(
      z.strictObject({
        request_id: id,
        kind: z.enum(['list_sessions', 'read_session']),
        agent_id: id,
        from: id,
        input: z.record(z.string(), z.union([z.string(), z.number()])),
      }),
    ),
    tasks: z.array(
      z.strictObject({
        task_id: id,
        agent_id: id,
        from: id,
        text: z.string(),
        status: z.enum(['pending', 'in_progress']),
        accepted_at: time.nullable(),
        /** true: the owner read this very text and approved it. false: the pair is trusted. */
        approved: z.boolean(),
      }),
    ),
  }),
  answer: z.strictObject({ accepted: z.boolean() }),
  task: z.strictObject({ task_id: id, status: z.enum(['in_progress', 'done', 'failed']) }),
  approval: z.strictObject({ choice: z.enum(['once', 'deny']).nullable() }),
  wait: z.strictObject({ to_do: z.number(), results: z.number() }),
  error: z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) }),
};

export type PollRequest = z.output<typeof responses.poll>['requests'][number];
