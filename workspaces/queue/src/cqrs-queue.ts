import { randomUUID } from 'node:crypto';
import { DeveloperError, messagingPolicyTool, serialize, type MessagingTarget } from '@leyyo/core';
import type { CqrsTransport } from '@leyyo/cqrs';
import { queues, type AddInput } from '@leyyo/queue';

/**
 * The options of the jobs a routed command becomes; the connection's own by default. `headers` are
 * own headers of every job (`{ Caller: 'sales-service' }`), which `authorize` of the worker reads
 * as `call.headers`; the connection writes `content-type`, the correlation id and `data-version`
 * itself (`leyyo.queue.reserved-header` at the first send for one of them). A header is what the
 * sender says, not a proof: whoever can add jobs to the queue can write it too.
 */
export type CqrsJobOptions = Pick<
  AddInput,
  'dataVersion' | 'headers' | 'delayMs' | 'priority' | 'retries' | 'retryDelayMs' | 'isBackoff'
>;

/** Where the jobs go: a queue of a connection, and how they are added. */
export interface CqrsQueueOptions {
  /** The queue, by name (`orders.create-order`) or by its policy. */
  readonly queue: MessagingTarget;
  /** The queue connection; `main` when left out. */
  readonly connection?: string;
  /** The options of every job added. */
  readonly job?: CqrsJobOptions;
  /**
   * The queue the worker answers on (request and reply over the queue): it adds a job there with
   * the result of the handler, or its refusal, named by the id of this job (`CqrsQueueReply`);
   * `cqrsQueueReplies` takes them in the sending service. Without it the result goes nowhere.
   */
  readonly reply?: string;
}

/** A queue by name or policy, or the queue with its connection and job options. */
export type CqrsQueueTarget = MessagingTarget | CqrsQueueOptions;

/**
 * The header that names the queue of the reply.
 * @internal
 */
export const REPLY_TO = 'Reply-To';

/**
 * The header with an id of its own for each command that wants a reply: a worker finds the reply
 * it kept by it, as job ids start again after a queue system lost its data.
 */
const REPLY_ID = 'Reply-Id';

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

  async send(message: object): Promise<unknown> {
    const { queue, connection, job, reply } = this._options;
    const data = this._dataOf(message);
    const headers =
      reply === undefined
        ? job?.headers
        : { ...job?.headers, [REPLY_TO]: reply, [REPLY_ID]: randomUUID() };
    return queues.get(connection).add(queue, {
      ...job,
      data,
      ...(headers === undefined ? {} : { headers }),
    });
  }

  /**
   * The fields as JSON: what a driver stores and the worker of the other service casts again.
   * Plain data as `serialize` of `@leyyo/core` makes a handler's answer (bigints as their digits,
   * dates as ISO text, maps and sets as objects and arrays), so a value JSON cannot hold never
   * ends in a native `TypeError`.
   * @throws {DeveloperError} `leyyo.cqrs.queue.circular-message` for a command that contains itself.
   */
  private _dataOf(message: object): unknown {
    let plain: unknown;
    try {
      plain = serialize(message);
    } catch {
      throw new DeveloperError(
        'leyyo.cqrs.queue.circular-message',
        `A ${message.constructor.name} sent to a queue has a circular reference`,
        {
          command: message.constructor.name,
          hint: 'A command goes to the queue as JSON; an object that contains itself never ends.',
          fix: 'Send a tree without back references: an id instead of the parent object.',
        },
      );
    }
    return JSON.parse(JSON.stringify(plain)) as unknown;
  }
}

/**
 * The transport of commands through a job queue: `cqrsCommands.route(CreateOrder,
 * cqrsQueue('orders.create-order'))` adds every `CreateOrder` sent as a job of that queue, with
 * its fields as JSON, on the `main` connection (or `{ queue, connection, job }`, `job.headers` for
 * own headers of every job, e.g. the sender's name for `authorize`). `cqrsCommands.send`
 * then resolves with the id of the job, once it is added; the handler runs later, in the service
 * whose `cqrsQueueWorker` takes the queue, and its result goes nowhere, or, with `reply`, to the
 * reply queue, named by that job id (`cqrsQueueReplies`). The job keeps the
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
