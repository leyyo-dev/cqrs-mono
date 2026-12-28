import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  asl,
  callSignal,
  compileHandler,
  ConflictError,
  DeveloperError,
  Field,
  HandlerTimeoutError,
  logger,
  ServiceUnavailableError,
  ValidationError,
  type MessagingTarget,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  cqrsQueries,
  CqrsQuery,
  QueryDto,
  type CommandExecutor,
  type CqrsReceived,
} from '@leyyo/cqrs';
import { QUEUE_JOB, queues, QueueWorkerStoppedError, workers, type AddInput } from '@leyyo/queue';
import { QueueMemory } from '@leyyo/queue/testing';
import {
  cqrsQueue,
  cqrsQueueReplies,
  cqrsQueueWorker,
  type CqrsQueueCall,
  type CqrsQueueReply,
} from '@leyyo/cqrs-queue';

/** A connected memory queue. */
async function open(name?: string): Promise<QueueMemory> {
  const queue = QueueMemory.create(name).configure({ retries: 1, retryDelayMs: 1 }).attach();
  await queue.connect();
  return queue;
}

/** How many tries of a 7-line order fail at runtime first. */
const flaky = { left: 0 };

/** How often an 8-line order, whose result contains itself, ran. */
const cyclic = { runs: 0 };

/** What the handlers of the receiving side saw. */
const seen: {
  command: unknown;
  correlationId: string | undefined;
  dataVersion?: number | undefined;
  signal?: AbortSignal | undefined;
  /** What an outgoing call given no signal takes. */
  callSignal?: AbortSignal | undefined;
}[] = [];

// The sending service: its copy of the contract, routed to the queue.
const Sent = (() => {
  @CqrsCommand()
  class CreateOrder extends CommandDto<string> {
    @Field('string')
    customerId!: string;
    @Field('leyyo.core.Integer')
    lines!: number;
  }
  return CreateOrder;
})();

// The handling service: the same contract, with its handler.
const Handled = (() => {
  @CqrsCommand()
  class CreateOrder extends CommandDto<string> {
    @Field('string')
    customerId!: string;
    @Field('leyyo.core.Integer')
    lines!: number;
  }
  return CreateOrder;
})();

@CqrsCommandHandler(Handled)
class CreateOrderHandler implements CommandExecutor<InstanceType<typeof Handled>> {
  execute(command: InstanceType<typeof Handled>, received?: CqrsReceived): string {
    if (command.lines > 9) {
      throw new DeveloperError('test.cqrs.too-many-lines');
    }
    if (command.lines === 7 && flaky.left-- > 0) {
      throw new ServiceUnavailableError('orders busy');
    }
    if (command.lines === 6) {
      cyclic.runs++;
      const loop: Record<string, unknown> = {};
      loop['self'] = loop;
      throw new ConflictError({ loop });
    }
    if (command.lines === 8) {
      cyclic.runs++;
      const loop: Record<string, unknown> = {};
      loop['self'] = loop;
      return loop as unknown as string;
    }
    seen.push({
      command,
      correlationId: asl.correlationId,
      ...(received?.dataVersion === undefined ? {} : { dataVersion: received.dataVersion }),
      signal: received?.signal,
      callSignal: callSignal.signal,
    });
    return `o-${command.customerId}`;
  }
}

/** The sending and the handling side with a reply queue, whose adds fail while `isDown` says so. */
async function openReplies(isDown: (add: number) => boolean, options: object = {}) {
  const queue = QueueMemory.create()
    .configure({ retries: 1, retryDelayMs: 1, ...options })
    .attach();
  await queue.connect();
  const replies: CqrsQueueReply[] = [];
  const keys: unknown[] = [];
  const add = queue.add.bind(queue);
  vi.spyOn(queue, 'add').mockImplementation(async (target: MessagingTarget, input: AddInput) => {
    if (target === 'orders.replies') {
      keys.push(input.key);
      if (isDown(keys.length)) {
        throw new ServiceUnavailableError('queue down');
      }
    }
    return add(target, input);
  });
  cqrsCommands.route(Sent, cqrsQueue({ queue: 'orders.create-order', reply: 'orders.replies' }));
  const worker = cqrsQueueWorker(Handled, 'orders.create-order');
  const replyWorker = cqrsQueueReplies('orders.replies', (reply) => {
    replies.push(reply);
  });
  const lifecycle = testTool.lifecycle([CreateOrderHandler]);
  await lifecycle.start();
  await workers.mount({ workers: [worker, replyWorker] });
  const send = (lines: number): Promise<unknown> =>
    cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c9', lines }));
  return { queue, replies, keys, lifecycle, send };
}

afterEach(async () => {
  vi.useRealTimers();
  await workers.stop();
  workers.$testReset();
  queues.$testReset();
  cqrsCommands.$testReset();
  cqrsQueries.$testReset();
  logger.$testReset();
  seen.length = 0;
});

describe('commands through a queue', () => {
  test('[cqrs-t48] a routed command becomes a job; the worker of the other side runs its handler', async () => {
    const queue = await open();
    cqrsCommands.route(Sent, cqrsQueue('orders.create-order'));
    const worker = cqrsQueueWorker(Handled, 'orders.create-order', { concurrency: 2 });
    assert.equal(worker.name, 'CreateOrderQueueWorker');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    const id = await asl.run(
      'test',
      () => cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c1', lines: 2 })),
      { correlationId: 'c-7' },
    );
    assert.equal(typeof id, 'string');
    await testTool.settle(30);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]?.command instanceof Handled);
    testMatch.like(seen[0].command, { customerId: 'c1', lines: 2 });
    assert.equal(seen[0].correlationId, 'c-7');
    testMatch.like(queue.native.get(id), {
      queue: 'orders.create-order',
      state: 'completed',
    });
    await lifecycle.stop();
  });

  test('[cqrs-t49] the sender validates first: a command that breaks its rules adds no job', async () => {
    const queue = await open();
    cqrsCommands.route(Sent, cqrsQueue('orders.create-order'));
    await assert.rejects(
      cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c1', lines: 'many' })),
      ValidationError,
    );
    assert.equal(queue.native.size, 0);
  });

  test('[cqrs-t50] a job whose data breaks the rules fails at once; a failing handler is tried again', async () => {
    const queue = await open();
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    const invalid = await queue.add('orders.create-order', {
      data: { customerId: 'c1', lines: 'many' },
      retries: 3,
    });
    const failing = await queue.add('orders.create-order', {
      data: { customerId: 'c1', lines: 10 },
    });
    await testTool.settle(30);
    testMatch.like(await queue.findJob('orders.create-order', invalid), {
      state: 'failed',
      attempts: 1,
    });
    testMatch.like(await queue.findJob('orders.create-order', failing), {
      state: 'failed',
      attempts: 2,
    });
    assert.equal(seen.length, 0);
    await lifecycle.stop();
  });

  test('[cqrs-t51] the queue may name its connection and the options of its jobs', async () => {
    await open();
    const other = await open('orders');
    cqrsCommands.route(
      Sent,
      cqrsQueue({ queue: 'orders.create-order', connection: 'orders', job: { priority: 5 } }),
    );
    const id = await cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c2', lines: 1 }));
    testMatch.like(other.native.get(id), { queue: 'orders.create-order' });
    testMatch.like(other.native.get(id)?.wire, { priority: 5 });
  });

  test('[cqrs-t52] a query cannot go through a queue', () => {
    @CqrsQuery()
    class CountOrders extends QueryDto<number> {}
    assert.throws(() => {
      cqrsQueries.route(CountOrders, cqrsQueue('orders.count-orders'));
    }, DeveloperError);
  });

  test('[cqrs-t53] the data version of the job reaches the handler', async () => {
    const queue = await open();
    cqrsCommands.route(Sent, cqrsQueue({ queue: 'orders.create-order', job: { dataVersion: 3 } }));
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    await cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c3', lines: 1 }));
    await testTool.settle(30);
    testMatch.same(
      seen.map((s) => s.dataVersion),
      [3],
    );
    assert.equal(queue.native.size, 1);
    await lifecycle.stop();
  });

  test('[cqrs-t54] authorize decides before the handler; a refused job runs nothing', async () => {
    const queue = await open();
    const asked: CqrsQueueCall[] = [];
    const worker = cqrsQueueWorker(Handled, 'orders.create-order', {
      authorize: (call) => {
        asked.push(call);
        return call.headers['Caller'] === 'sales-service';
      },
    });
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    const refused = await queue.add('orders.create-order', {
      data: { customerId: 'c4', lines: 1 },
      dataVersion: 2,
      retries: 0,
    });
    await testTool.settle(30);
    assert.equal(seen.length, 0);
    testMatch.like(await queue.findJob('orders.create-order', refused), { state: 'failed' });
    testMatch.like(asked[0], {
      name: 'CreateOrder',
      queue: 'orders.create-order',
      jobId: refused,
      dataVersion: 2,
      data: { customerId: 'c4', lines: 1 },
    });
    await queue.add('orders.create-order', {
      data: { customerId: 'c5', lines: 1 },
      headers: { Caller: 'sales-service' },
    });
    await testTool.settle(30);
    assert.equal(seen.length, 1);
    await lifecycle.stop();
  });

  test('[cqrs-t69] a worker without authorize is warned about once, at import; one with it is not', () => {
    const lines = logger.$testCapture();
    cqrsQueueWorker(Handled, 'orders.create-order');
    cqrsQueueWorker(Handled, 'orders.create-order', { authorize: () => true });
    const warned = lines.filter((l) => l.message.startsWith('A queue worker without authorize'));
    assert.equal(warned.length, 1);
    testMatch.like(warned[0]?.fields, { command: 'CreateOrder', queue: 'orders.create-order' });
  });

  test('[cqrs-t70] the handler gets the signal of its call in what it received', async () => {
    await open();
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    await queues.get().add('orders.create-order', { data: { customerId: 'c6', lines: 1 } });
    await testTool.settle(30);
    assert.ok(seen[0]?.signal instanceof AbortSignal);
    await lifecycle.stop();
  });

  test('[cqrs-t81] the signal of the handler is the one its outgoing calls take: the time of the job or a lost lease ends it, a stop of the worker does not', async () => {
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    // A job as the base of @leyyo/queue hands it over: `ctx.signal` follows a signal of the calls,
    // which a stop of the worker leaves alone; `job.signal` aborts at the stop too.
    const own = new AbortController();
    const calls = new AbortController();
    const plan = compileHandler(worker, 'run', { joinScope: true });
    await asl.run('queue', () =>
      plan.invoke({ customerId: 'c7', lines: 1 }, (ctx) => {
        ctx.setLocal(QUEUE_JOB, {
          queue: 'orders.create-order',
          id: 'j1',
          data: {},
          dataVersion: 1,
          headers: {},
          attempt: 1,
          signal: own.signal,
          progress: () => Promise.resolve(),
        });
        ctx.$leyyo.follow(calls.signal);
      }),
    );
    const [run] = seen;
    assert.ok(run?.signal !== undefined);
    assert.equal(run.signal, run.callSignal);
    own.abort(new QueueWorkerStoppedError({ name: 'orders.create-order' }));
    assert.equal(run.signal.aborted, false);
    const late = new HandlerTimeoutError({ timeoutMs: 1000 });
    calls.abort(late);
    assert.equal(run.signal.reason, late);
    await lifecycle.stop();
  });

  test('[cqrs-t55] a bigint goes as its digits; a circular command is a DeveloperError, never a native TypeError', async () => {
    const queue = await open();
    const transport = cqrsQueue('orders.create-order');
    const call = { name: 'CreateOrder', isQuery: false } as Parameters<typeof transport.send>[1];
    const id = await transport.send({ customerId: 'c1', total: 12345678901234567890n }, call);
    const value = queue.native.get(id as string)?.wire.value;
    testMatch.same(JSON.parse(value ?? 'null'), {
      customerId: 'c1',
      total: '12345678901234567890',
    });
    const circular: Record<string, unknown> = { customerId: 'c1' };
    circular['self'] = circular;
    const error = await testTool.rejectionOf(transport.send(circular, call));
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.message, 'A Object sent to a queue has a circular reference');
    assert.equal(queue.native.size, 1);
  });

  test('[cqrs-t57] the route gives every job its own headers, which authorize reads', async () => {
    await open();
    cqrsCommands.route(
      Sent,
      cqrsQueue({ queue: 'orders.create-order', job: { headers: { Caller: 'sales-service' } } }),
    );
    const asked: CqrsQueueCall[] = [];
    const worker = cqrsQueueWorker(Handled, 'orders.create-order', {
      authorize: (call) => {
        asked.push(call);
        return call.headers['Caller'] === 'sales-service';
      },
    });
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker] });
    await cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c6', lines: 1 }));
    await testTool.settle(30);
    assert.equal(seen.length, 1);
    assert.equal(asked[0]?.headers['Caller'], 'sales-service');
    // The connection writes its own headers; a route that names one fails at the send.
    const reserved = cqrsQueue({
      queue: 'orders.create-order',
      job: { headers: { 'Data-Version': '3' } },
    });
    const call = { name: 'CreateOrder', isQuery: false } as Parameters<typeof reserved.send>[1];
    const error = await testTool.rejectionOf(reserved.send({ customerId: 'c7', lines: 1 }, call));
    testMatch.like(error, { code: 'leyyo.queue.reserved-header' });
    await lifecycle.stop();
  });

  test('[cqrs-t59] with a reply queue the result of the handler comes back, named by the job id', async () => {
    await open();
    const replies: CqrsQueueReply[] = [];
    cqrsCommands.route(Sent, cqrsQueue({ queue: 'orders.create-order', reply: 'orders.replies' }));
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const replyWorker = cqrsQueueReplies('orders.replies', (reply) => {
      replies.push(reply);
    });
    assert.equal(replyWorker.name, 'OrdersRepliesReplyWorker');
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker, replyWorker] });
    const id = await cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c3', lines: 2 }));
    await testTool.settle(50);
    assert.deepEqual(replies, [{ jobId: id, command: 'CreateOrder', result: 'o-c3' }]);
    await lifecycle.stop();
  });

  test('[cqrs-t60] a refusal is answered and not tried again; a runtime failure is tried, then answered', async () => {
    const queue = await open();
    const replies: CqrsQueueReply[] = [];
    cqrsCommands.route(Sent, cqrsQueue({ queue: 'orders.create-order', reply: 'orders.replies' }));
    const worker = cqrsQueueWorker(Handled, 'orders.create-order');
    const replyWorker = cqrsQueueReplies('orders.replies', (reply) => {
      replies.push(reply);
    });
    const lifecycle = testTool.lifecycle([CreateOrderHandler]);
    await lifecycle.start();
    await workers.mount({ workers: [worker, replyWorker] });
    const refused = await cqrsCommands.send(
      Object.assign(new Sent(), { customerId: 'c4', lines: 12 }),
    );
    flaky.left = 1;
    const busy = await cqrsCommands.send(Object.assign(new Sent(), { customerId: 'c5', lines: 7 }));
    await testTool.settle(80);
    const byJob = new Map(replies.map((r) => [r.jobId, r]));
    testMatch.like(byJob.get(refused), {
      command: 'CreateOrder',
      error: { name: 'leyyo.core.DeveloperError' },
    });
    assert.equal(
      Object.keys(byJob.get(refused)?.error?.params ?? {}).some((k) => k.startsWith('$')),
      false,
    );
    testMatch.like(await queue.findJob('orders.create-order', refused), { state: 'completed' });
    assert.deepEqual(byJob.get(busy)?.result, 'o-c5');
    assert.equal(replies.length, 2);
    await lifecycle.stop();
  });

  test('[cqrs-t72] a reply that cannot be added once is added again; the handler runs once', async () => {
    const { queue, replies, keys, lifecycle, send } = await openReplies((add) => add === 1);
    const id = await send(2);
    await vi.waitFor(
      () => {
        assert.equal(replies.length, 1);
      },
      { timeout: 3000 },
    );
    assert.equal(seen.length, 1);
    assert.deepEqual(replies, [{ jobId: id, command: 'CreateOrder', result: 'o-c9' }]);
    // The same key on every try: an add that arrived although it failed is not doubled.
    const key = `reply:orders.create-order:${String(id)}`;
    assert.deepEqual(keys, [key, key]);
    testMatch.like(await queue.findJob('orders.create-order', String(id)), { state: 'completed' });
    await lifecycle.stop();
  });

  test('[cqrs-t73] while the reply queue stays down the job ends, logged as an error, and the handler never runs again', async () => {
    const { queue, replies, keys, lifecycle, send } = await openReplies(() => true);
    const lines = logger.$testCapture();
    vi.useFakeTimers();
    const id = await send(2);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(seen.length, 1);
    assert.ok(keys.length > 5 && keys.length < 15, `tries: ${String(keys.length)}`);
    assert.deepEqual(replies, []);
    testMatch.like(await queue.findJob('orders.create-order', String(id)), { state: 'completed' });
    assert.equal(
      lines.filter((l) => l.message.startsWith('a command ran, but its reply could not')).length,
      1,
    );
    vi.useRealTimers();
    await lifecycle.stop();
  });

  test('[cqrs-t74] a job taken again after its try timed out while the reply waited sends the kept reply', async () => {
    let isDown = true;
    const { replies, lifecycle, send } = await openReplies(() => isDown, {
      jobTimeoutMs: 1000,
      retryDelayMs: 300,
    });
    const id = await send(2);
    await testTool.settle(1100);
    isDown = false;
    await vi.waitFor(
      () => {
        assert.equal(replies.length, 1);
      },
      { timeout: 3000 },
    );
    assert.equal(seen.length, 1);
    assert.deepEqual(replies, [{ jobId: id, command: 'CreateOrder', result: 'o-c9' }]);
    await lifecycle.stop();
  });

  test('[cqrs-t78] a refusal whose params are no JSON is answered without them and never runs the handler again', async () => {
    cyclic.runs = 0;
    const lines = logger.$testCapture();
    const { queue, replies, lifecycle, send } = await openReplies(() => false);
    const id = await send(6);
    await testTool.settle(80);
    assert.equal(cyclic.runs, 1);
    assert.equal(replies.length, 1);
    testMatch.like(replies[0], {
      jobId: id,
      command: 'CreateOrder',
      error: { name: 'leyyo.core.ConflictError' },
    });
    assert.deepEqual(replies[0]?.error?.params, {});
    assert.equal(lines.filter((l) => l.message.startsWith('the params of a refusal')).length, 1);
    testMatch.like(await queue.findJob('orders.create-order', String(id)), { state: 'completed' });
    await lifecycle.stop();
  });

  test('[cqrs-t79] a try stopped while its reply waits to be added again adds it once more', async () => {
    // The adds wait about 250, 500 and 1000 ms; the try is stopped in the third wait and is the last.
    const { keys, replies, lifecycle, send } = await openReplies((add) => add <= 3, {
      retries: 0,
      jobTimeoutMs: 1000,
    });
    const id = await send(2);
    await testTool.settle(1300);
    assert.equal(keys.length, 4);
    assert.deepEqual(replies, [{ jobId: id, command: 'CreateOrder', result: 'o-c9' }]);
    assert.equal(seen.length, 1);
    // The time of the job ended the signal of its handler (the queue's `ctx.signal`).
    assert.ok(seen[0]?.signal?.reason instanceof HandlerTimeoutError);
    await lifecycle.stop();
  });

  test('[cqrs-t75] a result that is no JSON sends no reply and never runs the handler again', async () => {
    cyclic.runs = 0;
    const { queue, replies, lifecycle, send } = await openReplies(() => false);
    const id = await send(8);
    await testTool.settle(80);
    assert.equal(cyclic.runs, 1);
    assert.deepEqual(replies, []);
    testMatch.like(await queue.findJob('orders.create-order', String(id)), { state: 'completed' });
    await lifecycle.stop();
  });
});
