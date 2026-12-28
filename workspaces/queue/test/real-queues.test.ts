import { afterEach, describe, test, vi } from 'vitest';
import { Field } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { queues, workers } from '@leyyo/queue';
import { QueueAws } from '@leyyo/queue-aws';
import { sqs } from '@leyyo/queue-aws/sdk';
import { QueueBullmq } from '@leyyo/queue-bullmq';
import {
  cqrsQueue,
  cqrsQueueReplies,
  cqrsQueueWorker,
  type CqrsQueueReply,
} from '@leyyo/cqrs-queue';
import { vitestKit } from '@leyyo/test/vitest';

// The same round trip on real queue servers: a command through BullMQ (`ly-redis`) or SQS
// (`ly-elasticmq`), its handler on the other side, and its result back on a reply queue.
const bullmqUrl = testTool.envOf('QUEUE_BULLMQ')['url'];
const sqsEndpoint = testTool.envOf('QUEUE_AWS')['endpoint'];
const prefix = `c${String(process.pid)}x${String(Date.now())}`;

const Sent = (() => {
  @CqrsCommand()
  class PackOrder extends CommandDto<string> {
    @Field('string')
    orderId!: string;
  }
  return PackOrder;
})();

const Handled = (() => {
  @CqrsCommand()
  class PackOrder extends CommandDto<string> {
    @Field('string')
    orderId!: string;
  }
  return PackOrder;
})();

@CqrsCommandHandler(Handled)
class PackOrderHandler implements CommandExecutor<InstanceType<typeof Handled>> {
  execute(command: InstanceType<typeof Handled>): string {
    return `box-${command.orderId}`;
  }
}

/** Sends one command through the queue, waits for a reply, and answers the replies and the job id. */
async function roundTrip(
  queue: { connect(): Promise<unknown>; close(): Promise<unknown> },
  orderId: string,
  cleanup: () => Promise<void> = () => Promise.resolve(),
): Promise<{ replies: CqrsQueueReply[]; id: unknown }> {
  const replies: CqrsQueueReply[] = [];
  await queue.connect();
  cqrsCommands.route(
    Sent,
    cqrsQueue({ queue: `${prefix}.pack-order`, reply: `${prefix}.replies` }),
  );
  const worker = cqrsQueueWorker(Handled, `${prefix}.pack-order`);
  const replyWorker = cqrsQueueReplies(`${prefix}.replies`, (reply) => {
    replies.push(reply);
  });
  const lifecycle = testTool.lifecycle([PackOrderHandler]);
  await lifecycle.start();
  try {
    await workers.mount({ workers: [worker, replyWorker] });
    const id = await cqrsCommands.send(Object.assign(new Sent(), { orderId }));
    await vi.waitFor(
      () => {
        if (replies.length === 0) {
          throw new TypeError('no reply yet');
        }
      },
      { timeout: 15_000, interval: 100 },
    );
    return { replies, id };
  } finally {
    await workers.stop();
    await lifecycle.stop();
    await cleanup();
    await queue.close();
  }
}

afterEach(() => {
  workers.$testReset();
  queues.$testReset();
  cqrsCommands.$testReset();
});

describe.skipIf(bullmqUrl === undefined)('BullMQ (QUEUE_BULLMQ_URL)', () => {
  vitestKit.useRealRun({
    package: '@leyyo/cqrs-queue',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
  test('[cqrs-t64] a command goes through BullMQ and its result comes back on the reply queue', async () => {
    const queue = QueueBullmq.create()
      .configure({ url: bullmqUrl ?? '', keyPrefix: prefix })
      .attach();
    const { replies, id } = await roundTrip(queue, 'o-b1');
    testMatch.same(replies, [{ jobId: id, command: 'PackOrder', result: 'box-o-b1' }]);
  }, 30_000);
});

describe.skipIf(sqsEndpoint === undefined)('SQS (QUEUE_AWS_ENDPOINT)', () => {
  vitestKit.useRealRun({
    package: '@leyyo/cqrs-queue',
    target: 'ElasticMQ (softwaremill/elasticmq-native:latest)',
    kind: 'emulator',
  });
  test('[cqrs-t65] a command goes through SQS and its result comes back on the reply queue', async () => {
    const queue = QueueAws.create()
      .configure({ region: 'us-east-1', endpoint: sqsEndpoint ?? 'http://localhost' })
      .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    const { replies, id } = await roundTrip(queue, 'o-s1', async () => {
      const client = queue.native;
      const listed = await client.send(new sqs.ListQueuesCommand({ QueueNamePrefix: prefix }));
      for (const url of listed.QueueUrls ?? []) {
        await client.send(new sqs.DeleteQueueCommand({ QueueUrl: url }));
      }
    });
    testMatch.same(replies, [{ jobId: id, command: 'PackOrder', result: 'box-o-s1' }]);
  }, 30_000);
});
