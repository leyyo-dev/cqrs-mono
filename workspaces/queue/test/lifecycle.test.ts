import { afterEach, describe, expect, it } from 'vitest';
import { Container, Field, Injectable, Lifecycle, logger, OnShutdown, Registry } from '@leyyo/core';
import { Command, CommandDto, CommandHandler, commands, type CommandExecutor } from '@leyyo/cqrs';
import { QueueHost, queues, workers } from '@leyyo/queue';
import { QueueMemory } from '@leyyo/queue/testing';
import { CqrsQueueHost, cqrsQueueWorker } from '@leyyo/cqrs-queue';

// A file of its own: QueueHost starts every worker of the registry, so this file has one.

const seen: string[] = [];

@Command()
class ShipOrder extends CommandDto {
  @Field('string') orderId!: string;
}

@CommandHandler(ShipOrder)
class ShipOrderHandler implements CommandExecutor<ShipOrder> {
  execute(command: ShipOrder): void {
    seen.push(command.orderId);
  }
}

const worker = cqrsQueueWorker(ShipOrder, 'orders.ship-order');

/** What the bus had when the workers were about to stop. */
let hadHandler: boolean | undefined;

@Injectable()
class BeforeWorkersStop {
  @OnShutdown({ before: [QueueHost] })
  look(): void {
    hadHandler = commands.has(ShipOrder);
  }
}

const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  await workers.stop();
  workers.$testReset();
  queues.$testReset();
  commands.$testReset();
  logger.$testReset();
  seen.length = 0;
});

describe('[3.1] the handlers and the workers of QueueHost', () => {
  it('[3.1.1] a job waiting before the start runs its handler; the handlers outlive the workers', async () => {
    const queue = QueueMemory.create().configure({ retries: 0, retryDelayMs: 1 }).attach();
    await queue.connect();
    const waiting = await queue.add('orders.ship-order', { data: { orderId: 'o-1' } });
    const lifecycle = new Lifecycle({
      container: new Container({
        classes: [ShipOrderHandler, QueueHost, CqrsQueueHost, BeforeWorkersStop],
      }),
      registry: new Registry(),
    });
    await lifecycle.start();
    await settle();
    expect(worker.name).toBe('ShipOrderQueueWorker');
    expect(await queue.getJob('orders.ship-order', waiting)).toMatchObject({
      state: 'completed',
    });
    expect(seen).toEqual(['o-1']);
    // Past the drain the workers run until shutdown: the handlers are there for them.
    await lifecycle.stop();
    expect(hadHandler).toBe(true);
    expect(commands.has(ShipOrder)).toBe(false);
  });
});
