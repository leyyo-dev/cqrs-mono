import {
  BaseError,
  DeveloperError,
  getFqn,
  Input,
  logger,
  Output,
  serialize,
  type AnyClass,
} from '@leyyo/core';
import { MAX_KEY_LENGTH, OnJob, queues, Worker } from '@leyyo/queue';
import { retryTool } from '@leyyo/util-retry';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('CqrsReplies'));

/** How long the add of a reply is tried again: past a failover of the queue system. */
const RESEND_MS = 30_000;

/** The waits between the tries of a reply: 250 ms doubling up to 5 seconds. */
const RESEND_WAITS = { times: 20, delayMs: 250, maxDelayMs: 5000, jitter: 0.2 } as const;

/** The most replies kept in memory because they could not be added; the oldest goes first. */
const MAX_UNSENT = 1000;

/** The answer of a command sent through a queue with a reply queue. */
export interface CqrsQueueReply {
  /** The id of the job the command was sent as: what `cqrsCommands.send` answered. */
  readonly jobId: string;
  /** The class name of the command (`ChargeCard`). */
  readonly command: string;
  /** What the handler returned, as JSON; missing on a refusal. */
  readonly result?: unknown;
  /** The refusal of the handler: the FQN of its class, its message, its params (no `$` fields). */
  readonly error?: {
    readonly name: string;
    readonly message: string;
    readonly params: Readonly<Record<string, unknown>>;
  };
}

/** Takes the replies of a reply queue; what the sending service does with one. */
export type CqrsQueueReplyHandler = (reply: CqrsQueueReply) => void | Promise<void>;

/** Where a job of a worker is answered. */
interface ReplyTarget {
  readonly queue: string;
  readonly connection: string | undefined;
  /** The queue the job came from; job ids are counted per queue. */
  readonly source: string;
  readonly jobId: string;
  /** The headers of the job: the same on each of its tries. */
  readonly headers: Readonly<Record<string, string>>;
  readonly command: string;
  /** The signal of the try: once it aborts (stop, timeout, lost lease) the tries of the add end. */
  readonly signal: AbortSignal;
}

/**
 * Answers the jobs that name a reply queue.
 * @internal
 */
class CqrsReplies {
  /** The replies of handlers that ended but could not be answered, by job. */
  private readonly _unsent = new Map<string, CqrsQueueReply>();

  /**
   * Runs the handler of a job and adds its reply: the result, or a refusal, which ends the job; a
   * runtime failure is thrown, so the queue tries the job again. Once the handler ended, nothing
   * about the reply fails the job: a new try would run the handler, and its side effects, again.
   */
  async run(target: ReplyTarget, work: () => Promise<unknown>): Promise<void> {
    // The headers too (`Reply-Id`): BullMQ counts its job ids from 1 again after Redis lost its
    // data. Never the correlation id of the call: a job sent without one gets a new one per try.
    const job = `${target.source}:${target.jobId}:${JSON.stringify(target.headers)}`;
    const reply = this._unsent.get(job) ?? (await this._replyOf(target, work));
    if (reply === undefined || (await this._send(target, reply))) {
      this._unsent.delete(job);
      return;
    }
    this._unsent.delete(job);
    this._unsent.set(job, reply);
    if (this._unsent.size > MAX_UNSENT) {
      const [oldest] = this._unsent.keys();
      this._unsent.delete(oldest ?? job);
    }
  }

  /** The reply of the handler; `undefined` (logged) when its result cannot be written as JSON. */
  private async _replyOf(
    target: ReplyTarget,
    work: () => Promise<unknown>,
  ): Promise<CqrsQueueReply | undefined> {
    const { jobId, command } = target;
    let result: unknown;
    try {
      result = await work();
    } catch (e) {
      if (!this._isRefusal(e)) {
        throw e;
      }
      const error = BaseError.cast(e);
      return {
        jobId,
        command,
        error: {
          name: getFqn(error.constructor) ?? error.name,
          message: error.message,
          params: this._paramsOf(error, target),
        },
      };
    }
    try {
      return { jobId, command, result: this._json(result) };
    } catch (e) {
      log.error('a command ran, but its result cannot be written as JSON; no reply is sent', e, {
        command,
        queue: target.source,
        jobId,
        replyTo: target.queue,
      });
      return undefined;
    }
  }

  /**
   * The params of a refusal without its own `$` fields (its status), which stay inside the service;
   * none (logged) when they cannot be written as JSON: the refusal is still the answer, and
   * throwing here would run the handler again.
   */
  private _paramsOf(error: BaseError, target: ReplyTarget): Record<string, unknown> {
    try {
      const own = Object.entries(error.params).filter(([key]) => !key.startsWith('$'));
      return this._json(Object.fromEntries(own)) as Record<string, unknown>;
    } catch (e) {
      log.error(
        'the params of a refusal cannot be written as JSON; it is answered without them',
        e,
        {
          command: target.command,
          queue: target.source,
          jobId: target.jobId,
          refusal: getFqn(error.constructor) ?? error.name,
        },
      );
      return {};
    }
  }

  /**
   * Adds the reply, tried again for `RESEND_MS` while the queue system fails. The key makes a
   * repeated add (one that timed out but arrived) harmless while the first reply still waits.
   * Answers whether it was added; a failure is logged.
   */
  private async _send(target: ReplyTarget, reply: CqrsQueueReply): Promise<boolean> {
    const { source, jobId, signal } = target;
    const until = Date.now() + RESEND_MS;
    try {
      const queue = queues.get(target.connection);
      const key = `reply:${source}:${jobId}`;
      const input = {
        data: reply,
        ...(queue.hasUniqueKey && key.length <= MAX_KEY_LENGTH ? { key } : {}),
      };
      const add = (): Promise<unknown> => queue.add(target.queue, input);
      const isRetryable = (e: unknown): boolean => Date.now() < until && !this._isRefusal(e);
      if (!signal.aborted) {
        try {
          await retryTool.run(add, { ...RESEND_WAITS, isRetryable, signal });
          return true;
        } catch (e) {
          if (!isAborted(signal) || !isRetryable(e)) {
            throw e;
          }
        }
      }
      // An aborted try still adds its reply once, also one stopped while it waited to add again.
      await add();
      return true;
    } catch (e) {
      log.error('a command ran, but its reply could not be added; its sender gets none', e, {
        command: target.command,
        queue: source,
        jobId,
        replyTo: target.queue,
        isRefused: reply.error !== undefined,
      });
      return false;
    }
  }

  /** A refusal: a developer error, or a 4xx error but 408 and 429. */
  private _isRefusal(error: unknown): boolean {
    if (error instanceof DeveloperError) {
      return true;
    }
    if (!(error instanceof BaseError)) {
      return false;
    }
    const status = error.params['$status'];
    return (
      typeof status === 'number' &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      status !== 429
    );
  }

  private _json(value: unknown): unknown {
    return value === undefined ? null : (JSON.parse(JSON.stringify(serialize(value))) as unknown);
  }
}

/** Whether a signal aborted; read in a function, as it changes while the add is tried. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * The replies of the workers.
 * @internal
 */
export const cqrsReplies = new CqrsReplies();

/**
 * The worker of a reply queue, in the service that sent the commands: every reply (the result of
 * a command sent with `reply` of `cqrsQueue`, or its refusal) goes to `handle`, on whichever pod
 * takes it; a reply waits in the queue while no pod runs. A step of a `@leyyo/flow-saga` saga with
 * `awaitReply` waits for it:
 * ```ts
 * cqrsQueueReplies('payments.replies', (reply) => sagas.reply(reply));
 * ```
 * Call it at import, like `cqrsQueueWorker`; it answers the `@Worker` class it makes.
 */
export function cqrsQueueReplies(
  queue: string,
  handle: CqrsQueueReplyHandler,
  options: { readonly connection?: string; readonly concurrency?: number } = {},
): AnyClass {
  const { connection, concurrency } = options;

  @Worker(connection === undefined ? undefined : { connection })
  class CqrsReplyWorker {
    /** Hands one reply to the handler; an error of the handler fails the try. */
    @OnJob(queue, concurrency === undefined ? {} : { concurrency })
    @Input('object')
    @Output('undefined')
    async run(data: object): Promise<void> {
      await handle(data as CqrsQueueReply);
    }
  }

  // `payments.replies` gives `PaymentsRepliesReplyWorker` in the logs and the health checks.
  const pascal = queue
    .split(/[.-]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  Object.defineProperty(CqrsReplyWorker, 'name', { value: `${pascal}ReplyWorker` });
  return CqrsReplyWorker;
}
