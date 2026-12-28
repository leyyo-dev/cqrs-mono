import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Field, Injectable, logger, OnShutdown } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { QueueHost, queues, workers } from '@leyyo/queue';
import { QueueMemory } from '@leyyo/queue/testing';
import { CqrsQueueHost, cqrsQueueWorker } from '@leyyo/cqrs-queue';

// A file of its own: QueueHost starts every worker of the registry, so this file has one.

const seen: string[] = [];

@CqrsCommand()
class ShipOrder extends CommandDto {
  @Field('string')
  orderId!: string;
}

@CqrsCommandHandler(ShipOrder)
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
    hadHandler = cqrsCommands.has(ShipOrder);
  }
}

afterEach(async () => {
  await workers.stop();
  workers.$testReset();
  queues.$testReset();
  cqrsCommands.$testReset();
  logger.$testReset();
  seen.length = 0;
});

describe('the handlers and the workers of QueueHost', () => {
  test('[cqrs-t46] a job waiting before the start runs its handler; the handlers outlive the workers', async () => {
    const queue = QueueMemory.create().configure({ retries: 0, retryDelayMs: 1 }).attach();
    await queue.connect();
    const waiting = await queue.add('orders.ship-order', { data: { orderId: 'o-1' } });
    // The application names its classes, so the worker class is one of them.
    const lifecycle = testTool.lifecycle([
      ShipOrderHandler,
      worker,
      QueueHost,
      CqrsQueueHost,
      BeforeWorkersStop,
    ]);
    await lifecycle.start();
    await testTool.settle(30);
    assert.equal(worker.name, 'ShipOrderQueueWorker');
    testMatch.like(await queue.findJob('orders.ship-order', waiting), {
      state: 'completed',
    });
    testMatch.same(seen, ['o-1']);
    // Past the drain the workers run until shutdown: the handlers are there for them.
    await lifecycle.stop();
    assert.equal(hadHandler, true);
    assert.equal(cqrsCommands.has(ShipOrder), false);
  });
});
