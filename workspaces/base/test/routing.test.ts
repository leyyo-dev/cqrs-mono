import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { ConflictError, Field, ValidationError } from '@leyyo/core';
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
  type CqrsCall,
  type CqrsTransport,
  type QueryExecutor,
} from '@leyyo/cqrs';

afterEach(() => {
  commands.$testReset();
  queries.$testReset();
});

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

describe('routes', () => {
  test('[cqrs-t28] a routed command is validated and handed to its transport, without a handler here', async () => {
    @Command()
    class CreateInvoice extends CommandDto<string> {
      @Field('string')
      orderId!: string;
    }
    const transport = new FakeTransport(false, () => Promise.resolve('job-1'));
    commands.route(CreateInvoice, transport);
    assert.equal(commands.isRouted(CreateInvoice), true);
    const lifecycle = testTool.lifecycle([]);
    await lifecycle.start();
    assert.equal(
      await commands.send(Object.assign(new CreateInvoice(), { orderId: 'o1' })),
      'job-1',
    );
    await assert.rejects(
      commands.send(Object.assign(new CreateInvoice(), { orderId: { first: 'x' } })),
      ValidationError,
    );
    assert.equal(transport.sent.length, 1);
    assert.ok(transport.sent[0]?.message instanceof CreateInvoice);
    testMatch.like(transport.sent[0].message, { orderId: 'o1' });
    testMatch.same(transport.sent[0].call, { name: 'CreateInvoice', isQuery: false });
    assert.equal(commands.has(CreateInvoice), false);
    await lifecycle.stop();
  });

  test('[cqrs-t29] what the transport throws comes back to the sender', async () => {
    @Command()
    class VoidInvoice extends CommandDto {}
    commands.route(
      VoidInvoice,
      new FakeTransport(false, () => Promise.reject(new ConflictError('Invoice is paid'))),
    );
    await assert.rejects(commands.send(new VoidInvoice()), ConflictError);
  });

  test('[cqrs-t30] a command both routed and handled here fails the start', async () => {
    @Command()
    class SendInvoice extends CommandDto {}
    @CommandHandler(SendInvoice)
    class SendInvoiceHandler implements CommandExecutor<SendInvoice> {
      execute(): void {
        // nothing to do
      }
    }
    commands.route(SendInvoice, new FakeTransport(false, () => Promise.resolve(undefined)));
    const error = (await testTool.rejectionOf(() =>
      testTool.lifecycle([SendInvoiceHandler]).start(),
    )) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.routed-and-handled');
    testMatch.like(error.params, {
      message: 'SendInvoice',
      handler: 'SendInvoiceHandler',
      transport: 'fake',
    });
    assert.equal(typeof error.params['fix'], 'string');
  });

  test('[cqrs-t31] only a command class is routed, and only once', async () => {
    class PlainInvoice extends CommandDto {}
    const transport = new FakeTransport(false, () => Promise.resolve(undefined));
    const plain = (await testTool.rejectionOf(() => {
      commands.route(PlainInvoice, transport);
    })) as DeveloperError;
    assert.equal(plain.code, 'leyyo.cqrs.not-a-message');
    @Command()
    class MergeInvoices extends CommandDto {}
    commands.route(MergeInvoices, transport);
    const twice = (await testTool.rejectionOf(() => {
      commands.route(MergeInvoices, transport);
    })) as DeveloperError;
    assert.equal(twice.code, 'leyyo.cqrs.duplicate-route');
  });

  test('[cqrs-t32] a query goes only through a transport that answers', async () => {
    @Query()
    class CountInvoices extends QueryDto<number> {
      @Field('string')
      customerId!: string;
    }
    const error = (await testTool.rejectionOf(() => {
      queries.route(CountInvoices, new FakeTransport(false, () => Promise.resolve(undefined)));
    })) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.transport-kind');
    const transport = new FakeTransport(true, () => Promise.resolve(3));
    queries.route(CountInvoices, transport);
    const lifecycle = testTool.lifecycle([]);
    await lifecycle.start();
    assert.equal(await queries.ask(Object.assign(new CountInvoices(), { customerId: 'c1' })), 3);
    testMatch.same(transport.sent[0]?.call, { name: 'CountInvoices', isQuery: true });
    await lifecycle.stop();
  });

  test('[cqrs-t33] a received message runs its local handler with its fields cast and validated', async () => {
    const seen: unknown[] = [];
    @Command()
    class PayInvoice extends CommandDto<string> {
      @Field('string')
      invoiceId!: string;
      @Field('leyyo.core.Integer')
      amount!: number;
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
      @Field('string')
      invoiceId!: string;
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
    const lifecycle = testTool.lifecycle([PayInvoiceHandler, FindInvoiceHandler]);
    await lifecycle.start();
    assert.equal(await commands.receive(PayInvoice, { invoiceId: 'i1', amount: 5 }), 'paid i1');
    assert.ok(seen[0] instanceof PayInvoice);
    await assert.rejects(
      commands.receive(PayInvoice, { invoiceId: 'i1', amount: 'five' }),
      ValidationError,
    );
    assert.equal(await queries.receive(FindInvoice, { invoiceId: 'i2' }), 'invoice i2');
    const routed = (await testTool.rejectionOf(() =>
      commands.receive(ElsewhereInvoice, {}),
    )) as DeveloperError;
    assert.equal(routed.code, 'leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });

  test('[cqrs-t56] a message without a handler names the call that got it: send, ask or receive', async () => {
    @Command()
    class OpenLedger extends CommandDto {}
    @CommandHandler(OpenLedger)
    class OpenLedgerHandler implements CommandExecutor<OpenLedger> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = testTool.lifecycle([OpenLedgerHandler]);
    await lifecycle.start();
    // Declared after the start, so neither has a handler or a route.
    @Command()
    class CloseLedger extends CommandDto {}
    @Query()
    class CountLedgers extends QueryDto<number> {}
    const sent = (await testTool.rejectionOf(commands.send(new CloseLedger()))) as DeveloperError;
    const received = (await testTool.rejectionOf(() =>
      commands.receive(CloseLedger, {}),
    )) as DeveloperError;
    const asked = (await testTool.rejectionOf(queries.ask(new CountLedgers()))) as DeveloperError;
    const answered = (await testTool.rejectionOf(() =>
      queries.receive(CountLedgers, {}),
    )) as DeveloperError;
    assert.equal(sent.message, 'commands.send got CloseLedger, which has no command handler');
    assert.equal(
      received.message,
      'commands.receive got CloseLedger, which has no command handler',
    );
    assert.equal(asked.message, 'queries.ask got CountLedgers, which has no query handler');
    assert.equal(answered.message, 'queries.receive got CountLedgers, which has no query handler');
    for (const error of [sent, received, asked, answered]) {
      assert.equal(error.code, 'leyyo.cqrs.unknown-message');
    }
    testMatch.like(received.params, {
      hint: testMatch.text(/^commands\.receive takes a @Command\(\) class/),
      fix: testMatch.text('send CloseLedger to the service that handles it'),
    });
    await lifecycle.stop();
  });

  test('[cqrs-t58] route takes a list: each class goes to the transport, a class twice is refused', () => {
    @Command()
    class OpenTicket extends CommandDto<string> {
      @Field('string')
      title!: string;
    }
    @Command()
    class CloseTicket extends CommandDto {
      @Field('string')
      id!: string;
    }
    @Query()
    class FindTicket extends QueryDto<string> {
      @Field('string')
      id!: string;
    }
    const transport = new FakeTransport(true, () => Promise.resolve(null));
    commands.route([OpenTicket, CloseTicket], transport);
    queries.route([FindTicket], transport);
    assert.deepEqual(
      [commands.isRouted(OpenTicket), commands.isRouted(CloseTicket), queries.isRouted(FindTicket)],
      [true, true, true],
    );
    assert.throws(
      () => {
        commands.route([CloseTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
    @Command()
    class ReopenTicket extends CommandDto {
      @Field('string')
      id!: string;
    }
    // All or none: a wrong class in the list routes none of the others.
    assert.throws(
      () => {
        commands.route([ReopenTicket, CloseTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
    assert.equal(commands.isRouted(ReopenTicket), false);
    assert.throws(
      () => {
        commands.route([ReopenTicket, ReopenTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
  });
});
