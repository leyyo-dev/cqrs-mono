import type { AnyClass } from '@leyyo/core';
import { commands, type CommandDto } from '@leyyo/cqrs';
import { OnJob, Worker } from '@leyyo/queue';
import { cqrsQueueOptionsOf, type CqrsQueueTarget } from './cqrs-queue.ts';

/** Options of `cqrsQueueWorker`. */
export interface CqrsQueueWorkerOptions {
  /** How many jobs of the queue this process runs at once; 1 by default. */
  readonly concurrency?: number;
}

/**
 * The worker of a queue of commands, in the service that handles them: every job of the queue
 * runs the local `@CommandHandler` of `command` through `commands.receive`, so the field rules,
 * the transaction, the log line, the metrics and the span of `@leyyo/cqrs` apply. Data that does
 * not pass the field rules fails the job at once; an error of the handler is a failed try, tried
 * again as the queue says.
 * ```ts
 * cqrsQueueWorker(CreateOrder, 'orders.create-order', { concurrency: 5 });
 * ```
 * Call it at import, before the application starts: it makes a `@Worker` class (returned, for
 * `workers.mount({ workers })` in tests), which `QueueHost` starts with the others. The class
 * of `command` comes from the contracts package both services share.
 */
export function cqrsQueueWorker(
  command: abstract new () => CommandDto<unknown>,
  target: CqrsQueueTarget,
  options: CqrsQueueWorkerOptions = {},
): AnyClass {
  const { queue, connection } = cqrsQueueOptionsOf(target);
  const handled: AnyClass = command;

  @Worker(connection === undefined ? undefined : { connection })
  class CqrsQueueWorker {
    /**
     *
     */
    @OnJob(queue, options.concurrency === undefined ? {} : { concurrency: options.concurrency })
    async run(data: unknown): Promise<void> {
      await commands.receive(handled, data);
    }
  }

  // One class per command; its name tells them apart in the logs and the health checks.
  Object.defineProperty(CqrsQueueWorker, 'name', { value: `${command.name}QueueWorker` });
  return CqrsQueueWorker;
}
