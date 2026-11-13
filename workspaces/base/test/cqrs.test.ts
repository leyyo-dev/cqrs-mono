import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  asl,
  BaseError,
  Container,
  DeveloperError,
  Field,
  inject,
  Injectable,
  Lifecycle,
  Registry,
  runInScope,
  stereotypes,
  tracing,
  ValidationError,
  type AnyClass,
  type TraceSpan,
} from '@leyyo/core';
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

/** A lifecycle that sees only the given classes. */
function lifecycleOf(classes: readonly AnyClass[]): Lifecycle {
  return new Lifecycle({ container: new Container({ classes }), registry: new Registry() });
}

/** The DeveloperError a promise rejects with. */
async function developerErrorOf(promise: Promise<unknown>): Promise<DeveloperError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof DeveloperError) {
      return e;
    }
    throw e;
  }
  return expect.unreachable('no error');
}

describe('[1.1] commands', () => {
  it('[1.1.1] a command is validated, runs its handler from the container and returns its result', async () => {
    @Injectable()
    class OrderStore {
      readonly ids: string[] = [];
    }
    @Command()
    class CreateOrder extends CommandDto<string> {
      @Field('string') customerId!: string;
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
    const lifecycle = lifecycleOf([OrderStore, CreateOrderHandler]);
    await lifecycle.start();
    const result = commands.send(Object.assign(new CreateOrder(), { customerId: 'c1' }));
    expectTypeOf(result).toEqualTypeOf<Promise<string>>();
    expect(await result).toBe('o-c1');
    expect(commands.has(CreateOrder)).toBe(true);
    expect(stereotypes.of(CreateOrderHandler)?.kind).toBe('command-handler');
    expect(stereotypes.of(CreateOrder)).toMatchObject({ kind: 'dto', sub: 'command' });
    await lifecycle.stop();
    expect(commands.has(CreateOrder)).toBe(false);
  });

  it('[1.1.2] a command that breaks its field rules never reaches the handler', async () => {
    const seen: string[] = [];
    @Command()
    class RenameOrder extends CommandDto {
      @Field('string') name!: string;
    }
    @CommandHandler(RenameOrder)
    class RenameOrderHandler implements CommandExecutor<RenameOrder> {
      execute(command: RenameOrder): void {
        seen.push(command.name);
      }
    }
    const lifecycle = lifecycleOf([RenameOrderHandler]);
    await lifecycle.start();
    const bad = Object.assign(new RenameOrder(), { name: { first: 'x' } });
    await expect(commands.send(bad)).rejects.toBeInstanceOf(ValidationError);
    expect(seen).toEqual([]);
    await lifecycle.stop();
  });

  it('[1.1.3] a handler that asks for it runs inside the configured transaction', async () => {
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
      @Field('boolean') isFailing!: boolean;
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
    const lifecycle = lifecycleOf([PayOrderHandler, NoteOrderHandler]);
    await lifecycle.start();
    await commands.send(Object.assign(new PayOrder(), { isFailing: false }));
    await expect(
      commands.send(Object.assign(new PayOrder(), { isFailing: true })),
    ).rejects.toBeInstanceOf(DeveloperError);
    await commands.send(new NoteOrder());
    expect(steps).toEqual(['begin', 'pay', 'commit', 'begin', 'pay', 'rollback', 'note']);
    await lifecycle.stop();
  });

  it('[1.1.4] a command runs in the context of the caller; a native error comes back as a BaseError', async () => {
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
    const lifecycle = lifecycleOf([TouchOrderHandler]);
    await lifecycle.start();
    await expect(runInScope('test', () => commands.send(new TouchOrder()))).rejects.toBeInstanceOf(
      BaseError,
    );
    expect(kinds).toEqual(['test']);
    await lifecycle.stop();
  });
});

describe('[1.2] queries', () => {
  it('[1.2.1] a query is validated and answered by its handler', async () => {
    interface Order {
      readonly id: string;
    }
    @Query()
    class GetOrder extends QueryDto<Order | undefined> {
      @Field('string') orderId!: string;
    }
    @QueryHandler(GetOrder)
    class GetOrderHandler implements QueryExecutor<GetOrder> {
      execute(query: GetOrder): Promise<Order | undefined> {
        return Promise.resolve(query.orderId === 'o1' ? { id: 'o1' } : undefined);
      }
    }
    const lifecycle = lifecycleOf([GetOrderHandler]);
    await lifecycle.start();
    const answer = queries.ask(Object.assign(new GetOrder(), { orderId: 'o1' }));
    expectTypeOf(answer).toEqualTypeOf<Promise<Order | undefined>>();
    expect(await answer).toEqual({ id: 'o1' });
    expect(await queries.ask(Object.assign(new GetOrder(), { orderId: 'o2' }))).toBeUndefined();
    await expect(queries.ask(new GetOrder())).rejects.toBeInstanceOf(ValidationError);
    expect(stereotypes.of(GetOrderHandler)?.kind).toBe('query-handler');
    await lifecycle.stop();
  });

  it('[1.2.2] a command is not a query: asking it is a developer error', async () => {
    @Command()
    class CloseOrder extends CommandDto {}
    @CommandHandler(CloseOrder)
    class CloseOrderHandler implements CommandExecutor<CloseOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = lifecycleOf([CloseOrderHandler]);
    await lifecycle.start();
    const error = await developerErrorOf(queries.ask(new CloseOrder() as QueryDto<void>));
    expect(error.code).toBe('leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });
});

describe('[1.3] checks at start', () => {
  it('[1.3.1] two handlers of one command fail the start', async () => {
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
    const error = await developerErrorOf(
      lifecycleOf([ShipOrderHandler, ShipOrderAgainHandler]).start(),
    );
    expect(error.code).toBe('leyyo.cqrs.duplicate-handler');
    expect(commands.has(ShipOrder)).toBe(false);
  });

  it('[1.3.2] a command or a query without a handler fails the start', async () => {
    @Command()
    class ArchiveOrder extends CommandDto {}
    const error = await developerErrorOf(lifecycleOf([]).start());
    expect(error.code).toBe('leyyo.cqrs.no-handler');
    expect(error.params['messages']).toEqual([ArchiveOrder.name]);
    commands.$testReset();
    @Query()
    class CountOrders extends QueryDto<number> {}
    const second = await developerErrorOf(lifecycleOf([]).start());
    expect(second.code).toBe('leyyo.cqrs.no-handler');
    expect(second.params['messages']).toEqual([CountOrders.name]);
  });

  it('[1.3.3] a handler of a class that is not a command fails the start', async () => {
    class PlainOrder extends CommandDto {}
    @CommandHandler(PlainOrder)
    class PlainOrderHandler implements CommandExecutor<PlainOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const error = await developerErrorOf(lifecycleOf([PlainOrderHandler]).start());
    expect(error.code).toBe('leyyo.cqrs.not-a-message');
  });

  it('[1.3.4] a transactional handler without a configured transaction fails the start', async () => {
    @Command()
    class RefundOrder extends CommandDto {}
    @CommandHandler(RefundOrder, { transaction: true })
    class RefundOrderHandler implements CommandExecutor<RefundOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const error = await developerErrorOf(lifecycleOf([RefundOrderHandler]).start());
    expect(error.code).toBe('leyyo.cqrs.no-transaction');
  });

  it('[1.3.5] sending before the start, or a plain object, is a developer error', async () => {
    @Command()
    class HoldOrder extends CommandDto {}
    const early = await developerErrorOf(commands.send(new HoldOrder()));
    expect(early.code).toBe('leyyo.cqrs.unknown-message');
    @CommandHandler(HoldOrder)
    class HoldOrderHandler implements CommandExecutor<HoldOrder> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = lifecycleOf([HoldOrderHandler]);
    await lifecycle.start();
    const plain = await developerErrorOf(commands.send({}));
    expect(plain.code).toBe('leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });

  it('[1.3.6] a handler without execute fails the start', async () => {
    @Command()
    class LockOrder extends CommandDto {}
    // Only the type check is bypassed here, to reach the check at start.
    const decorate = CommandHandler(LockOrder) as unknown as (
      value: AnyClass,
      context: ClassDecoratorContext,
    ) => void;
    @decorate
    class LockOrderHandler {}
    const error = await developerErrorOf(lifecycleOf([LockOrderHandler]).start());
    expect(error.code).toBe('leyyo.cqrs.no-execute');
  });
});

describe('[1.4] traces', () => {
  it('[1.4.1] every call in a context runs in a span of its own, ended with its error', async () => {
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
      @Field('string') into!: string;
    }
    @CommandHandler(MergeOrders)
    class MergeOrdersHandler implements CommandExecutor<MergeOrders> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = lifecycleOf([MergeOrdersHandler]);
    await lifecycle.start();
    await runInScope('test', async () => {
      await commands.send(Object.assign(new MergeOrders(), { into: 'o1' }));
      await commands.send(new MergeOrders()).catch(() => undefined);
    });
    expect(spans).toEqual(['command MergeOrders:ok', 'command MergeOrders:ValidationError']);
    await lifecycle.stop();
  });
});
