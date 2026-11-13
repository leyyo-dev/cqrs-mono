import { afterEach, describe, expect, it } from 'vitest';
import {
  ConflictError,
  Container,
  DeveloperError,
  Field,
  Lifecycle,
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
  QueryHandler,
  type CommandExecutor,
  type CqrsCall,
  type CqrsTransport,
  type QueryExecutor,
} from '@leyyo/cqrs';

afterEach(() => {
  commands.$testReset();
  queries.$testReset();
});

/** A lifecycle that sees only the given classes. */
function lifecycleOf(classes: readonly AnyClass[]): Lifecycle {
  return new Lifecycle({ container: new Container({ classes }), registry: new Registry() });
}

/** The DeveloperError a call throws or a promise rejects with. */
async function developerErrorOf(work: () => unknown): Promise<DeveloperError> {
  try {
    await work();
  } catch (e) {
    if (e instanceof DeveloperError) {
      return e;
    }
    throw e;
  }
  return expect.unreachable('no error');
}

/** A transport that keeps what it is given and answers `answer`. */
class FakeTransport implements CqrsTransport {
  readonly tech = 'fake';
  readonly sent: { message: object; call: CqrsCall }[] = [];

  constructor(
    readonly canCarryQueries: boolean,
    private readonly _answer: () => Promise<unknown>,
  ) {}

  send(message: object, call: CqrsCall): Promise<unknown> {
    this.sent.push({ message, call });
    return this._answer();
  }
}

describe('[4.1] routes', () => {
  it('[4.1.1] a routed command is validated and handed to its transport, without a handler here', async () => {
    @Command()
    class CreateInvoice extends CommandDto<string> {
      @Field('string') orderId!: string;
    }
    const transport = new FakeTransport(false, () => Promise.resolve('job-1'));
    commands.route(CreateInvoice, transport);
    expect(commands.isRouted(CreateInvoice)).toBe(true);
    const lifecycle = lifecycleOf([]);
    await lifecycle.start();
    expect(await commands.send(Object.assign(new CreateInvoice(), { orderId: 'o1' }))).toBe(
      'job-1',
    );
    await expect(
      commands.send(Object.assign(new CreateInvoice(), { orderId: { first: 'x' } })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.message).toBeInstanceOf(CreateInvoice);
    expect(transport.sent[0]?.message).toMatchObject({ orderId: 'o1' });
    expect(transport.sent[0]?.call).toEqual({ name: 'CreateInvoice', isQuery: false });
    expect(commands.has(CreateInvoice)).toBe(false);
    await lifecycle.stop();
  });

  it('[4.1.2] what the transport throws comes back to the sender', async () => {
    @Command()
    class VoidInvoice extends CommandDto {}
    commands.route(
      VoidInvoice,
      new FakeTransport(false, () => Promise.reject(new ConflictError('Invoice is paid'))),
    );
    await expect(commands.send(new VoidInvoice())).rejects.toBeInstanceOf(ConflictError);
  });

  it('[4.1.3] a command both routed and handled here fails the start', async () => {
    @Command()
    class SendInvoice extends CommandDto {}
    @CommandHandler(SendInvoice)
    class SendInvoiceHandler implements CommandExecutor<SendInvoice> {
      execute(): void {
        // nothing to do
      }
    }
    commands.route(SendInvoice, new FakeTransport(false, () => Promise.resolve(undefined)));
    const error = await developerErrorOf(() => lifecycleOf([SendInvoiceHandler]).start());
    expect(error.code).toBe('leyyo.cqrs.routed-and-handled');
    expect(error.params).toMatchObject({
      message: 'SendInvoice',
      handler: 'SendInvoiceHandler',
      transport: 'fake',
    });
    expect(error.params['fix']).toBeTypeOf('string');
  });

  it('[4.1.4] only a command class is routed, and only once', async () => {
    class PlainInvoice extends CommandDto {}
    const transport = new FakeTransport(false, () => Promise.resolve(undefined));
    const plain = await developerErrorOf(() => {
      commands.route(PlainInvoice, transport);
    });
    expect(plain.code).toBe('leyyo.cqrs.not-a-message');
    @Command()
    class MergeInvoices extends CommandDto {}
    commands.route(MergeInvoices, transport);
    const twice = await developerErrorOf(() => {
      commands.route(MergeInvoices, transport);
    });
    expect(twice.code).toBe('leyyo.cqrs.duplicate-route');
  });

  it('[4.1.5] a query goes only through a transport that answers', async () => {
    @Query()
    class CountInvoices extends QueryDto<number> {
      @Field('string') customerId!: string;
    }
    const error = await developerErrorOf(() => {
      queries.route(CountInvoices, new FakeTransport(false, () => Promise.resolve(undefined)));
    });
    expect(error.code).toBe('leyyo.cqrs.transport-kind');
    const transport = new FakeTransport(true, () => Promise.resolve(3));
    queries.route(CountInvoices, transport);
    const lifecycle = lifecycleOf([]);
    await lifecycle.start();
    expect(await queries.ask(Object.assign(new CountInvoices(), { customerId: 'c1' }))).toBe(3);
    expect(transport.sent[0]?.call).toEqual({ name: 'CountInvoices', isQuery: true });
    await lifecycle.stop();
  });

  it('[4.1.6] a received message runs its local handler with its fields cast and validated', async () => {
    const seen: unknown[] = [];
    @Command()
    class PayInvoice extends CommandDto<string> {
      @Field('string') invoiceId!: string;
      @Field('integer') amount!: number;
    }
    @CommandHandler(PayInvoice)
    class PayInvoiceHandler implements CommandExecutor<PayInvoice> {
      execute(command: PayInvoice): string {
        seen.push(command);
        return `paid ${command.invoiceId}`;
      }
    }
    @Query()
    class FindInvoice extends QueryDto<string> {
      @Field('string') invoiceId!: string;
    }
    @QueryHandler(FindInvoice)
    class FindInvoiceHandler implements QueryExecutor<FindInvoice> {
      execute(query: FindInvoice): string {
        return `invoice ${query.invoiceId}`;
      }
    }
    @Command()
    class ElsewhereInvoice extends CommandDto {}
    commands.route(ElsewhereInvoice, new FakeTransport(false, () => Promise.resolve(undefined)));
    const lifecycle = lifecycleOf([PayInvoiceHandler, FindInvoiceHandler]);
    await lifecycle.start();
    expect(await commands.receive(PayInvoice, { invoiceId: 'i1', amount: 5 })).toBe('paid i1');
    expect(seen[0]).toBeInstanceOf(PayInvoice);
    await expect(
      commands.receive(PayInvoice, { invoiceId: 'i1', amount: 'five' }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await queries.receive(FindInvoice, { invoiceId: 'i2' })).toBe('invoice i2');
    const routed = await developerErrorOf(() => commands.receive(ElsewhereInvoice, {}));
    expect(routed.code).toBe('leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });
});
