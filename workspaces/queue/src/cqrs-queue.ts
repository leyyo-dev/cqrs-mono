import { messagingPolicyTool, type MessagingTarget } from '@leyyo/core';
import type { CqrsTransport } from '@leyyo/cqrs';
import { queues, type AddInput } from '@leyyo/queue';

/** The options of the jobs a routed command becomes; the connection's own by default. */
export type CqrsJobOptions = Pick<
  AddInput,
  'dataVersion' | 'delayMs' | 'priority' | 'retries' | 'retryDelayMs' | 'isBackoff'
>;

/** Where the jobs go: a queue of a connection, and how they are added. */
export interface CqrsQueueOptions {
  /** The queue, by name (`orders.create-order`) or by its policy. */
  readonly queue: MessagingTarget;
  /** The queue connection; `main` when left out. */
  readonly connection?: string;
  /** The options of every job added. */
  readonly job?: CqrsJobOptions;
}

/** A queue by name or policy, or the queue with its connection and job options. */
export type CqrsQueueTarget = MessagingTarget | CqrsQueueOptions;

/** The options of a target; a policy has `target`, never `queue`. */
const optionsOf = (target: CqrsQueueTarget): CqrsQueueOptions =>
  typeof target === 'object' && 'queue' in target ? target : { queue: target };

/** Adds every command routed to it as a job of one queue. */
class CqrsQueueTransport implements CqrsTransport {
  readonly tech = 'queue';
  readonly canCarryQueries = false;
  private readonly _options: CqrsQueueOptions;

  constructor(options: CqrsQueueOptions) {
    this._options = options;
    // A malformed queue name fails here, where the route is written, not at the first send.
    messagingPolicyTool.nameOf(options.queue);
  }

  send(message: object): Promise<unknown> {
    const { queue, connection, job } = this._options;
    // The fields as JSON: what a driver stores and the worker of the other service casts again.
    const data = JSON.parse(JSON.stringify(message)) as unknown;
    return queues.get(connection).add(queue, { ...job, data });
  }
}

/**
 * The transport of commands through a job queue: `commands.route(CreateOrder,
 * cqrsQueue('orders.create-order'))` adds every `CreateOrder` sent as a job of that queue, with
 * its fields as JSON, on the `main` connection (or `{ queue, connection, job }`). `commands.send`
 * then resolves with the id of the job, once it is added; the handler runs later, in the service
 * whose `cqrsQueueWorker` takes the queue, and its result goes nowhere. The job keeps the
 * correlation id of the call. Queries cannot be routed to it (`leyyo.cqrs.transport-kind`): no
 * answer comes back.
 */
export function cqrsQueue(target: CqrsQueueTarget): CqrsTransport {
  return new CqrsQueueTransport(optionsOf(target));
}

/**
 * The queue and connection of a target, for the worker.
 * @internal
 */
export const cqrsQueueOptionsOf = optionsOf;
