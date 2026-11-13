import { afterEach, describe, expect, it } from 'vitest';
import {
  asl,
  Container,
  DeveloperError,
  Field,
  Lifecycle,
  logger,
  Registry,
  ValidationError,
  type AnyClass,
} from '@leyyo/core';
import {
  Command,
  CommandDto,
  CommandHandler,
  commands,
  queries,
  Query,
  QueryDto,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { queues, workers } from '@leyyo/queue';
import { QueueMemory } from '@leyyo/queue/testing';
import { cqrsQueue, cqrsQueueWorker } from '@leyyo/cqrs-queue';

/** A connected memory queue. */
async function open(name?: string): Promise<QueueMemory> {
  const queue = QueueMemory.create(name).configure({ retries: 1, retryDelayMs: 1 }).attach();
  await queue.connect();
  return queue;
}

/** A lifecycle that sees only the given classes. */
function lifecycleOf(classes: readonly AnyClass[]): Lifecycle {
  return new Lifecycle({ container: new Container({ classes }), registry: new Registry() });
}

/** Waits a little for the memory queue to run what it has. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** What the handlers of the receiving side saw. */
const seen: { command: unknown; correlationId: string | undefined }[] = [];

// The sending service: its copy of the contract, routed to the queue.
const Sent = (() => {
  @Command()
  class CreateOrder extends CommandDto<string> {
    @Field('string') customerId!: string;
    @Field('integer') lines!: number;
  }
  return CreateOrder;
})();

// The handling service: the same contract, with its handler.
const Handled = (() => {
  @Command()
  class CreateOrder extends CommandDto<string> {
    @Field('string') customerId!: string;
    @Field('integer') lines!: number;
  }
  return CreateOrder;
})();

@CommandHandler(Handled)
class CreateOrderHandler implements CommandExecutor<InstanceType<typeof Handled>> {
  execute(command: InstanceType<typeof Handled>): string {
    if (command.lines > 9) {
      throw new DeveloperError('test.cqrs.too-many-lines');
    }
    seen.push({ command, correlationId: asl.correlationId });
    return `o-${command.customerId}`;
  }
}

afterEach(async () => {
  await workers.stop();
  workers.$testReset();
  queues.$testReset();
  commands.$testReset();
  queries.$testReset();
  logger.$testReset();
  seen.length = 0;
});

describe('[1.1] commands through a queue', () => {
  it('[1.1.1] a routed command becomes a job; the worker of the other side runs its handler', async () => {
    const queue = await open();
    commands.route(Sent, cqrsQueue('orders.create-order'));
    const worker = cqrsQueueWorker(Handled, 'orders.create-order', { concurrency: 2 });
    expect(worker.name).toBe('CreateOrderQueueWorker');
    const lifecycle = lifecycleOf([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    const id = await asl.run(
      'test',
      () => commands.send(Object.assign(new Sent(), { customerId: 'c1', lines: 2 })),
      { correlationId: 'c-7' },
    );
    expect(typeof id).toBe('string');
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.command).toBeInstanceOf(Handled);
    expect(seen[0]?.command).toMatchObject({ customerId: 'c1', lines: 2 });
    expect(seen[0]?.correlationId).toBe('c-7');
    expect(queue.native.get(id)).toMatchObject({
      queue: 'orders.create-order',
      state: 'completed',
    });
    await lifecycle.stop();
  });

  it('[1.1.2] the sender validates first: a command that breaks its rules adds no job', async () => {
    const queue = await open();
    commands.route(Sent, cqrsQueue('orders.create-order'));
    await expect(
      commands.send(Object.assign(new Sent(), { customerId: 'c1', lines: 'many' })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(queue.native.size).toBe(0);
  });

  it('[1.1.3] a job whose data breaks the rules fails at once; a failing handler is tried again', async () => {
    const queue = await open();
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const lifecycle = lifecycleOf([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    const invalid = await queue.add('orders.create-order', {
      data: { customerId: 'c1', lines: 'many' },
      retries: 3,
    });
    const failing = await queue.add('orders.create-order', {
      data: { customerId: 'c1', lines: 10 },
    });
    await settle();
    expect(await queue.getJob('orders.create-order', invalid)).toMatchObject({
      state: 'failed',
      attempts: 1,
    });
    expect(await queue.getJob('orders.create-order', failing)).toMatchObject({
      state: 'failed',
      attempts: 2,
    });
    expect(seen).toHaveLength(0);
    await lifecycle.stop();
  });

  it('[1.1.4] the queue may name its connection and the options of its jobs', async () => {
    await open();
    const other = await open('orders');
    commands.route(
      Sent,
      cqrsQueue({ queue: 'orders.create-order', connection: 'orders', job: { priority: 5 } }),
    );
    const id = await commands.send(Object.assign(new Sent(), { customerId: 'c2', lines: 1 }));
    expect(other.native.get(id)).toMatchObject({ queue: 'orders.create-order' });
    expect(other.native.get(id)?.wire).toMatchObject({ priority: 5 });
  });

  it('[1.1.5] a query cannot go through a queue', () => {
    @Query()
    class CountOrders extends QueryDto<number> {}
    expect(() => {
      queries.route(CountOrders, cqrsQueue('orders.count-orders'));
    }).toThrow(DeveloperError);
  });
});
