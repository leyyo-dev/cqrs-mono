import {
  BaseError,
  DeveloperError,
  getFqn,
  Input,
  Output,
  serialize,
  type AnyClass,
} from '@leyyo/core';
import { OnJob, queues, Worker } from '@leyyo/queue';

/** The answer of a command sent through a queue with a reply queue. */
export interface CqrsQueueReply {
  /** The id of the job the command was sent as: what `commands.send` answered. */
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
  readonly jobId: string;
  readonly command: string;
}

/**
 * Answers the jobs that name a reply queue.
 * @internal
 */
class CqrsReplies {
  /**
   * Runs the handler of a job and adds its reply: the result, or a refusal, which ends the job; a
   * runtime failure is thrown, so the queue tries the job again.
   */
  async run(target: ReplyTarget, work: () => Promise<unknown>): Promise<void> {
    let reply: CqrsQueueReply;
    try {
      const result = await work();
      reply = { jobId: target.jobId, command: target.command, result: this._json(result) };
    } catch (e) {
      if (!this._isRefusal(e)) {
        throw e;
      }
      const error = BaseError.cast(e);
      reply = {
        jobId: target.jobId,
        command: target.command,
        error: {
          name: getFqn(error.constructor) ?? error.name,
          message: error.message,
          // The error's own `$` fields (its status) stay inside the service.
          params: this._json(
            Object.fromEntries(
              Object.entries(error.params).filter(([key]) => !key.startsWith('$')),
            ),
          ) as Record<string, unknown>,
        },
      };
    }
    await queues.get(target.connection).add(target.queue, { data: reply });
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
