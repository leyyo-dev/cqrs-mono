import {
  ForbiddenError,
  Input,
  logger,
  Output,
  type AnyClass,
  type HandlerContext,
} from '@leyyo/core';
import { cqrsCommands, type CommandDto } from '@leyyo/cqrs';
import { OnJob, QUEUE_JOB, Worker } from '@leyyo/queue';
import { cqrsQueueOptionsOf, REPLY_TO, type CqrsQueueTarget } from './cqrs-queue.ts';
import { cqrsReplies } from './cqrs-queue-replies.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('CqrsQueueWorker'));

/** One job of a queue of commands, as `authorize` sees it. */
export interface CqrsQueueCall {
  /** The command class the worker runs. */
  readonly type: AnyClass;
  /** Its class name (`CreateOrder`). */
  readonly name: string;
  /** The queue the job came from. */
  readonly queue: string;
  /** The id the queue system gave the job. */
  readonly jobId: string;
  /** The try that runs now, 1 for the first. */
  readonly attempt: number;
  /** The version of the data's schema the sender wrote. */
  readonly dataVersion: number;
  /** The own headers of the job, as the sender added them (`job.headers` of `cqrsQueue`). */
  readonly headers: Readonly<Record<string, string>>;
  /** The fields of the command, cast and checked by its field rules (`@Input` of the worker). */
  readonly data: unknown;
}

/**
 * Decides whether a job of the queue may run its command: `false` fails the try with
 * `ForbiddenError` (tried again as the queue says, like every failed try); throwing fails it with
 * that error. A queue carries no caller of its own: what `authorize` can check is what the job
 * carries (its headers, which the sending route sets with `job.headers`; its data) and the policy
 * of the queue. A header is what the sender says, not a proof.
 */
export type CqrsQueueAuthorize = (
  call: CqrsQueueCall,
  ctx: HandlerContext,
) => boolean | Promise<boolean>;

/** Options of `cqrsQueueWorker`. */
export interface CqrsQueueWorkerOptions {
  /** How many jobs of the queue this process runs at once; 1 by default. */
  readonly concurrency?: number;
  /**
   * Runs before the handler of every job. Without it, whoever can add jobs to the queue is
   * trusted: the command runs as the system, with no caller (the queue does not carry the
   * sender's identity), so keep the writers of the queue to the services of its policy.
   */
  readonly authorize?: CqrsQueueAuthorize;
}

/**
 * The worker of a queue of commands, in the service that handles them: every job of the queue
 * runs the local `@CqrsCommandHandler` of `command` through `cqrsCommands.receive`, so the field rules,
 * the transaction, the log line, the metrics and the span of `@leyyo/cqrs` apply; the job's
 * `dataVersion` reaches the handler (`execute(command, { dataVersion })`). With
 * `options.authorize`, it decides first (`false` is `ForbiddenError`); without it the publishers
 * of the queue are trusted. Data that does not pass the field rules fails the job at once; an
 * error of the handler is a failed try, tried again as the queue says. A job with a reply queue
 * (`reply` of `cqrsQueue`) is answered there: the result, or a refusal (a 4xx error, a
 * `DeveloperError`), which ends the job without another try; a runtime failure is tried again and
 * answered only when a try succeeds or refuses. A reply that cannot be added is tried again for
 * 30 seconds, then logged as an error; it never runs the handler again.
 * ```ts
 * cqrsQueueWorker(CreateOrder, 'orders.create-order', { concurrency: 5 });
 * ```
 * Call it at import, before the application starts: it makes a `@Worker` class (returned, for
 * `workers.mount({ workers })` in tests), which `QueueHost` starts with the other workers of the
 * application; an application that names its own `classes` lists the returned class among them.
 * The class of `command` comes from the contracts package both services share.
 */
export function cqrsQueueWorker(
  command: abstract new () => CommandDto<unknown>,
  target: CqrsQueueTarget,
  options: CqrsQueueWorkerOptions = {},
): AnyClass {
  const { queue, connection } = cqrsQueueOptionsOf(target);
  const handled: AnyClass = command;
  const { authorize } = options;
  if (authorize === undefined) {
    // Said once per worker, at import: every writer of the queue is trusted then.
    log.warn('A queue worker without authorize runs every job of its queue as the system', {
      command: command.name,
      queue,
      hint: 'Whoever can add jobs to the queue runs the command; the queue carries no caller.',
      fix: 'Pass authorize to cqrsQueueWorker to check the headers or the data of each job, or keep the writers of the queue to the services of its policy.',
    });
  }

  @Worker(connection === undefined ? undefined : { connection })
  class CqrsQueueWorker {
    /** Runs one job: `authorize` when given, then the local handler of the command. */
    @OnJob(queue, options.concurrency === undefined ? {} : { concurrency: options.concurrency })
    @Input(handled)
    @Output('undefined')
    async run(data: unknown, ctx: HandlerContext): Promise<void> {
      const job = ctx.get(QUEUE_JOB);
      // The signal of the call, which the handler's outgoing calls take too: it ends with the time
      // of the job or its lease, not when the worker stops (`job.signal` does), so a deploy cuts no
      // payment in flight. It is `callSignal.signal`, as `CqrsReceived.signal` says.
      const { signal } = ctx;
      if (authorize !== undefined) {
        const call: CqrsQueueCall = {
          type: handled,
          name: handled.name,
          queue: job.queue,
          jobId: job.id,
          attempt: job.attempt,
          dataVersion: job.dataVersion,
          headers: job.headers,
          data,
        };
        // Only `true` allows: an object such as `{ allowed: false }` is truthy too.
        const answer: unknown = await authorize(call, ctx);
        if (answer !== true) {
          throw new ForbiddenError({ command: handled.name, queue: job.queue, jobId: job.id });
        }
      }
      const replyTo = job.headers[REPLY_TO];
      if (replyTo === undefined) {
        await cqrsCommands.receive(handled, data, { dataVersion: job.dataVersion, signal });
        return;
      }
      await cqrsReplies.run(
        {
          queue: replyTo,
          connection,
          source: job.queue,
          jobId: job.id,
          headers: job.headers,
          command: handled.name,
          // The job's own: a stop ends the wait for the reply queue too.
          signal: job.signal,
        },
        () => cqrsCommands.receive(handled, data, { dataVersion: job.dataVersion, signal }),
      );
    }
  }

  // One class per command; its name tells them apart in the logs and the health checks.
  Object.defineProperty(CqrsQueueWorker, 'name', { value: `${command.name}QueueWorker` });
  return CqrsQueueWorker;
}
