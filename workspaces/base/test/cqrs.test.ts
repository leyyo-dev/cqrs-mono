import { afterEach, describe, expectTypeOf, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  asl,
  BaseError,
  DeveloperError,
  Field,
  inject,
  Injectable,
  runInScope,
  stereotypes,
  tracing,
  ValidationError,
  type AnyClass,
  type TraceSpan,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  Command,
  CommandDto,
  CommandHandler,
  commands,
  queries,
  Query,
  QueryDto,
  QueryHandler,
  type CommandExecutor,
  type QueryExecutor,
} from '@leyyo/cqrs';

afterEach(() => {
  commands.$testReset();
  queries.$testReset();
  tracing.$testReset();
});

describe('commands', () => {
  test('[cqrs-t13] a command is validated, runs its handler from the container and returns its result', async () => {
    @Injectable()
    class OrderStore {
      readonly ids: string[] = [];
    }
    @Command()
    class CreateOrder extends CommandDto<string> {
      @Field('string')
      customerId!: string;
    }
    @CommandHandler(CreateOrder)
    class CreateOrderHandler implements CommandExecutor<CreateOrder> {
      private readonly _store = inject(OrderStore);
      execute(command: CreateOrder): string {
        const id = `o-${command.customerId}`;
        this._store.ids.push(id);
        return id;
      }
    }
    const lifecycle = testTool.lifecycle([OrderStore, CreateOrderHandler]);
    await lifecycle.start();
    const result = commands.send(Object.assign(new CreateOrder(), { customerId: 'c1' }));
    expectTypeOf(result).toEqualTypeOf<Promise<string>>();
    assert.equal(await result, 'o-c1');
    assert.equal(commands.has(CreateOrder), true);
    assert.equal(stereotypes.of(CreateOrderHandler)?.kind, 'command-handler');
    testMatch.like(stereotypes.of(CreateOrder), { kind: 'dto', sub: 'command' });
    await lifecycle.stop();
    assert.equal(commands.has(CreateOrder), false);
  });

  test('[cqrs-t14] a command that breaks its field rules never reaches the handler', async () => {
    const seen: string[] = [];
    @Command()
    class RenameOrder extends CommandDto {
      @Field('string')
      name!: string;
    }
    @CommandHandler(RenameOrder)
    class RenameOrderHandler implements CommandExecutor<RenameOrder> {
      execute(command: RenameOrder): void {
        seen.push(command.name);
      }
    }
    const lifecycle = testTool.lifecycle([RenameOrderHandler]);
    await lifecycle.start();
    const bad = Object.assign(new RenameOrder(), { name: { first: 'x' } });
    await assert.rejects(commands.send(bad), ValidationError);
    testMatch.same(seen, []);
    await lifecycle.stop();
  });

  test('[cqrs-t15] a handler that asks for it runs inside the configured transaction', async () => {
    const steps: string[] = [];
    commands.configure({
      transaction: async (work) => {
        steps.push('begin');
        try {
          const result = await work();
          steps.push('commit');
          return result;
        } catch (e) {
          steps.push('rollback');
          throw e;
        }
      },
    });
    @Command()
    class PayOrder extends CommandDto {
      @Field('boolean')
      isFailing!: boolean;
    }
    @CommandHandler(PayOrder, { transaction: true })
    class PayOrderHandler implements CommandExecutor<PayOrder> {
      execute(command: PayOrder): void {
        steps.push('pay');
        if (command.isFailing) {
          throw new DeveloperError('test.cqrs.pay-failed');
        }
      }
    }
    @Command()
    class NoteOrder extends CommandDto {}
    @CommandHandler(NoteOrder)
    class NoteOrderHandler implements CommandExecutor<NoteOrder> {
      execute(): void {
        steps.push('note');
      }
    }
    const lifecycle = testTool.lifecycle([PayOrderHandler, NoteOrderHandler]);
    await lifecycle.start();
    await commands.send(Object.assign(new PayOrder(), { isFailing: false }));
    await assert.rejects(
      commands.send(Object.assign(new PayOrder(), { isFailing: true })),
      DeveloperError,
    );
    await commands.send(new NoteOrder());
    testMatch.same(steps, ['begin', 'pay', 'commit', 'begin', 'pay', 'rollback', 'note']);
    await lifecycle.stop();
  });

  test('[cqrs-t16] a command runs in the context of the caller; a native error comes back as a BaseError', async () => {
    const kinds: string[] = [];
    @Command()
    class TouchOrder extends CommandDto {}
    @CommandHandler(TouchOrder)
    class TouchOrderHandler implements CommandExecutor<TouchOrder> {
      execute(): void {
        kinds.push(asl.kind ?? '');
        throw new TypeError('broken');
      }
    }
    const lifecycle = testTool.lifecycle([TouchOrderHandler]);
    await lifecycle.start();
    await assert.rejects(
      runInScope('test', () => commands.send(new TouchOrder())),
      BaseError,
    );
    testMatch.same(kinds, ['test']);
    await lifecycle.stop();
  });
});

describe('queries', () => {
  test('[cqrs-t17] a query is validated and answered by its handler', async () => {
    interface Order {
      readonly id: string;
    }
    @Query()
    class GetOrder extends QueryDto<Order | undefined> {
      @Field('string')
      orderId!: string;
    }
    @QueryHandler(GetOrder)
    class GetOrderHandler implements QueryExecutor<GetOrder> {
      execute(query: GetOrder): Promise<Order | undefined> {
        return Promise.resolve(query.orderId === 'o1' ? { id: 'o1' } : undefined);
      }
    }
    const lifecycle = testTool.lifecycle([GetOrderHandler]);
    await lifecycle.start();
    const answer = queries.ask(Object.assign(new GetOrder(), { orderId: 'o1' }));
    expectTypeOf(answer).toEqualTypeOf<Promise<Order | undefined>>();
    testMatch.same(await answer, { id: 'o1' });
    assert.equal(await queries.ask(Object.assign(new GetOrder(), { orderId: 'o2' })), undefined);
    await assert.rejects(queries.ask(new GetOrder()), ValidationError);
    assert.equal(stereotypes.of(GetOrderHandler)?.kind, 'query-handler');
    await lifecycle.stop();
  });

  test('[cqrs-t66] a query never runs inside the configured transaction', async () => {
    const steps: string[] = [];
    commands.configure({
      transaction: async (work) => {
        steps.push('begin');
        const result = await work();
        steps.push('commit');
        return result;
      },
    });
    @Command()
    class ShipOrder extends CommandDto {}
    @CommandHandler(ShipOrder, { transaction: true })
    class ShipOrderHandler implements CommandExecutor<ShipOrder> {
      execute(): void {
        steps.push('ship');
      }
    }
    @Query()
    class CountOrders extends QueryDto<number> {}
    @QueryHandler(CountOrders)
    class CountOrdersHandler implements QueryExecutor<CountOrders> {
      execute(): number {
        steps.push('count');
        return 3;
      }
    }
    const lifecycle = testTool.lifecycle([ShipOrderHandler, CountOrdersHandler]);
    await lifecycle.start();
    assert.equal(await queries.ask(new CountOrders()), 3);
    await commands.send(new ShipOrder());
    testMatch.same(steps, ['count', 'begin', 'ship', 'commit']);
    await lifecycle.stop();
  });

  test('[cqrs-t18] a command is not a query: asking it is a developer error', async () => {
    @Command()
    class CloseOrder extends CommandDto {}
    @CommandHandler(CloseOrder)
    class CloseOrderHandler implements CommandExecutor<CloseOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = testTool.lifecycle([CloseOrderHandler]);
    await lifecycle.start();
    const error = (await testTool.rejectionOf(
      queries.ask(new CloseOrder() as QueryDto<void>),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });
});

describe('checks at start', () => {
  test('[cqrs-t19] two handlers of one command fail the start', async () => {
    @Command()
    class ShipOrder extends CommandDto {}
    @CommandHandler(ShipOrder)
    class ShipOrderHandler implements CommandExecutor<ShipOrder> {
      execute(): void {
        // nothing to do
      }
    }
    @CommandHandler(ShipOrder)
    class ShipOrderAgainHandler implements CommandExecutor<ShipOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const error = (await testTool.rejectionOf(
      testTool.lifecycle([ShipOrderHandler, ShipOrderAgainHandler]).start(),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.duplicate-handler');
    assert.equal(commands.has(ShipOrder), false);
  });

  test('[cqrs-t20] a command or a query without a handler fails the start', async () => {
    @Command()
    class ArchiveOrder extends CommandDto {}
    const error = (await testTool.rejectionOf(testTool.lifecycle([]).start())) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.no-handler');
    testMatch.same(error.params['messages'], [ArchiveOrder.name]);
    commands.$testReset();
    @Query()
    class CountOrders extends QueryDto<number> {}
    const second = (await testTool.rejectionOf(testTool.lifecycle([]).start())) as DeveloperError;
    assert.equal(second.code, 'leyyo.cqrs.no-handler');
    testMatch.same(second.params['messages'], [CountOrders.name]);
  });

  test('[cqrs-t21] a handler of a class that is not a command fails the start', async () => {
    class PlainOrder extends CommandDto {}
    @CommandHandler(PlainOrder)
    class PlainOrderHandler implements CommandExecutor<PlainOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const error = (await testTool.rejectionOf(
      testTool.lifecycle([PlainOrderHandler]).start(),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.not-a-message');
  });

  test('[cqrs-t22] a transactional handler without a configured transaction fails the start', async () => {
    @Command()
    class RefundOrder extends CommandDto {}
    @CommandHandler(RefundOrder, { transaction: true })
    class RefundOrderHandler implements CommandExecutor<RefundOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const error = (await testTool.rejectionOf(
      testTool.lifecycle([RefundOrderHandler]).start(),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.no-transaction');
  });

  test('[cqrs-t23] sending before the start, or a plain object, is a developer error', async () => {
    @Command()
    class HoldOrder extends CommandDto {}
    const early = (await testTool.rejectionOf(commands.send(new HoldOrder()))) as DeveloperError;
    assert.equal(early.code, 'leyyo.cqrs.unknown-message');
    @CommandHandler(HoldOrder)
    class HoldOrderHandler implements CommandExecutor<HoldOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = testTool.lifecycle([HoldOrderHandler]);
    await lifecycle.start();
    const plain = (await testTool.rejectionOf(commands.send({}))) as DeveloperError;
    assert.equal(plain.code, 'leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });

  test('[cqrs-t24] a handler without execute fails the start', async () => {
    @Command()
    class LockOrder extends CommandDto {}
    // Only the type check is bypassed here, to reach the check at start.
    const decorate = CommandHandler(LockOrder) as unknown as (
      value: AnyClass,
      context: ClassDecoratorContext,
    ) => void;
    @decorate
    class LockOrderHandler {}
    const error = (await testTool.rejectionOf(
      testTool.lifecycle([LockOrderHandler]).start(),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.no-execute');
  });
});

describe('traces', () => {
  test('[cqrs-t25] every call in a context runs in a span of its own, ended with its error', async () => {
    const spans: string[] = [];
    tracing.use({
      start: (name): TraceSpan => ({
        within: (fn) => fn(),
        end: (_attributes, error) => spans.push(`${name}:${error?.name ?? 'ok'}`),
      }),
      extract: () => undefined,
      inject: () => undefined,
      activeIds: () => undefined,
    });
    @Command()
    class MergeOrders extends CommandDto {
      @Field('string')
      into!: string;
    }
    @CommandHandler(MergeOrders)
    class MergeOrdersHandler implements CommandExecutor<MergeOrders> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = testTool.lifecycle([MergeOrdersHandler]);
    await lifecycle.start();
    await runInScope('test', async () => {
      await commands.send(Object.assign(new MergeOrders(), { into: 'o1' }));
      await commands.send(new MergeOrders()).catch(() => undefined);
    });
    testMatch.same(spans, ['command MergeOrders:ok', 'command MergeOrders:ValidationError']);
    await lifecycle.stop();
  });
});
