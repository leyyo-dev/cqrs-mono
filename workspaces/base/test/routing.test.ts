import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { ConflictError, Field, ValidationError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  cqrsQueries,
  CqrsQuery,
  QueryDto,
  CqrsQueryHandler,
  type CommandExecutor,
  type CqrsCall,
  type CqrsTransport,
  type QueryExecutor,
} from '@leyyo/cqrs';

afterEach(() => {
  cqrsCommands.$testReset();
  cqrsQueries.$testReset();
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
    @CqrsCommand()
    class CreateInvoice extends CommandDto<string> {
      @Field('string')
      orderId!: string;
    }
    const transport = new FakeTransport(false, () => Promise.resolve('job-1'));
    cqrsCommands.route(CreateInvoice, transport);
    assert.equal(cqrsCommands.isRouted(CreateInvoice), true);
    const lifecycle = testTool.lifecycle([]);
    await lifecycle.start();
    assert.equal(
      await cqrsCommands.send(Object.assign(new CreateInvoice(), { orderId: 'o1' })),
      'job-1',
    );
    await assert.rejects(
      cqrsCommands.send(Object.assign(new CreateInvoice(), { orderId: { first: 'x' } })),
      ValidationError,
    );
    assert.equal(transport.sent.length, 1);
    assert.ok(transport.sent[0]?.message instanceof CreateInvoice);
    testMatch.like(transport.sent[0].message, { orderId: 'o1' });
    testMatch.same(transport.sent[0].call, { name: 'CreateInvoice', isQuery: false });
    assert.equal(cqrsCommands.has(CreateInvoice), false);
    await lifecycle.stop();
  });

  test('[cqrs-t29] what the transport throws comes back to the sender', async () => {
    @CqrsCommand()
    class VoidInvoice extends CommandDto {}
    cqrsCommands.route(
      VoidInvoice,
      new FakeTransport(false, () => Promise.reject(new ConflictError('Invoice is paid'))),
    );
    await assert.rejects(cqrsCommands.send(new VoidInvoice()), ConflictError);
  });

  test('[cqrs-t30] a command both routed and handled here fails the start', async () => {
    @CqrsCommand()
    class SendInvoice extends CommandDto {}
    @CqrsCommandHandler(SendInvoice)
    class SendInvoiceHandler implements CommandExecutor<SendInvoice> {
      execute(): void {
        // nothing to do
      }
    }
    cqrsCommands.route(SendInvoice, new FakeTransport(false, () => Promise.resolve(undefined)));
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
      cqrsCommands.route(PlainInvoice, transport);
    })) as DeveloperError;
    assert.equal(plain.code, 'leyyo.cqrs.not-a-message');
    @CqrsCommand()
    class MergeInvoices extends CommandDto {}
    cqrsCommands.route(MergeInvoices, transport);
    const twice = (await testTool.rejectionOf(() => {
      cqrsCommands.route(MergeInvoices, transport);
    })) as DeveloperError;
    assert.equal(twice.code, 'leyyo.cqrs.duplicate-route');
  });

  test('[cqrs-t32] a query goes only through a transport that answers', async () => {
    @CqrsQuery()
    class CountInvoices extends QueryDto<number> {
      @Field('string')
      customerId!: string;
    }
    const error = (await testTool.rejectionOf(() => {
      cqrsQueries.route(CountInvoices, new FakeTransport(false, () => Promise.resolve(undefined)));
    })) as DeveloperError;
    assert.equal(error.code, 'leyyo.cqrs.transport-kind');
    const transport = new FakeTransport(true, () => Promise.resolve(3));
    cqrsQueries.route(CountInvoices, transport);
    const lifecycle = testTool.lifecycle([]);
    await lifecycle.start();
    assert.equal(
      await cqrsQueries.ask(Object.assign(new CountInvoices(), { customerId: 'c1' })),
      3,
    );
    testMatch.same(transport.sent[0]?.call, { name: 'CountInvoices', isQuery: true });
    await lifecycle.stop();
  });

  test('[cqrs-t33] a received message runs its local handler with its fields cast and validated', async () => {
    const seen: unknown[] = [];
    @CqrsCommand()
    class PayInvoice extends CommandDto<string> {
      @Field('string')
      invoiceId!: string;
      @Field('leyyo.core.Integer')
      amount!: number;
    }
    @CqrsCommandHandler(PayInvoice)
    class PayInvoiceHandler implements CommandExecutor<PayInvoice> {
      execute(command: PayInvoice): string {
        seen.push(command);
        return `paid ${command.invoiceId}`;
      }
    }
    @CqrsQuery()
    class FindInvoice extends QueryDto<string> {
      @Field('string')
      invoiceId!: string;
    }
    @CqrsQueryHandler(FindInvoice)
    class FindInvoiceHandler implements QueryExecutor<FindInvoice> {
      execute(query: FindInvoice): string {
        return `invoice ${query.invoiceId}`;
      }
    }
    @CqrsCommand()
    class ElsewhereInvoice extends CommandDto {}
    cqrsCommands.route(
      ElsewhereInvoice,
      new FakeTransport(false, () => Promise.resolve(undefined)),
    );
    const lifecycle = testTool.lifecycle([PayInvoiceHandler, FindInvoiceHandler]);
    await lifecycle.start();
    assert.equal(await cqrsCommands.receive(PayInvoice, { invoiceId: 'i1', amount: 5 }), 'paid i1');
    assert.ok(seen[0] instanceof PayInvoice);
    await assert.rejects(
      cqrsCommands.receive(PayInvoice, { invoiceId: 'i1', amount: 'five' }),
      ValidationError,
    );
    assert.equal(await cqrsQueries.receive(FindInvoice, { invoiceId: 'i2' }), 'invoice i2');
    const routed = (await testTool.rejectionOf(() =>
      cqrsCommands.receive(ElsewhereInvoice, {}),
    )) as DeveloperError;
    assert.equal(routed.code, 'leyyo.cqrs.unknown-message');
    await lifecycle.stop();
  });

  test('[cqrs-t56] a message without a handler names the call that got it: send, ask or receive', async () => {
    @CqrsCommand()
    class OpenLedger extends CommandDto {}
    @CqrsCommandHandler(OpenLedger)
    class OpenLedgerHandler implements CommandExecutor<OpenLedger> {
      execute(): void {
        // nothing to do
      }
    }
    const lifecycle = testTool.lifecycle([OpenLedgerHandler]);
    await lifecycle.start();
    // Declared after the start, so neither has a handler or a route.
    @CqrsCommand()
    class CloseLedger extends CommandDto {}
    @CqrsQuery()
    class CountLedgers extends QueryDto<number> {}
    const sent = (await testTool.rejectionOf(
      cqrsCommands.send(new CloseLedger()),
    )) as DeveloperError;
    const received = (await testTool.rejectionOf(() =>
      cqrsCommands.receive(CloseLedger, {}),
    )) as DeveloperError;
    const asked = (await testTool.rejectionOf(
      cqrsQueries.ask(new CountLedgers()),
    )) as DeveloperError;
    const answered = (await testTool.rejectionOf(() =>
      cqrsQueries.receive(CountLedgers, {}),
    )) as DeveloperError;
    assert.equal(sent.message, 'cqrsCommands.send got CloseLedger, which has no command handler');
    assert.equal(
      received.message,
      'cqrsCommands.receive got CloseLedger, which has no command handler',
    );
    assert.equal(asked.message, 'cqrsQueries.ask got CountLedgers, which has no query handler');
    assert.equal(
      answered.message,
      'cqrsQueries.receive got CountLedgers, which has no query handler',
    );
    for (const error of [sent, received, asked, answered]) {
      assert.equal(error.code, 'leyyo.cqrs.unknown-message');
    }
    testMatch.like(received.params, {
      hint: testMatch.text(/^cqrsCommands\.receive takes a @CqrsCommand\(\) class/),
      fix: testMatch.text('send CloseLedger to the service that handles it'),
    });
    await lifecycle.stop();
  });

  test('[cqrs-t58] route takes a list: each class goes to the transport, a class twice is refused', () => {
    @CqrsCommand()
    class OpenTicket extends CommandDto<string> {
      @Field('string')
      title!: string;
    }
    @CqrsCommand()
    class CloseTicket extends CommandDto {
      @Field('string')
      id!: string;
    }
    @CqrsQuery()
    class FindTicket extends QueryDto<string> {
      @Field('string')
      id!: string;
    }
    const transport = new FakeTransport(true, () => Promise.resolve(null));
    cqrsCommands.route([OpenTicket, CloseTicket], transport);
    cqrsQueries.route([FindTicket], transport);
    assert.deepEqual(
      [
        cqrsCommands.isRouted(OpenTicket),
        cqrsCommands.isRouted(CloseTicket),
        cqrsQueries.isRouted(FindTicket),
      ],
      [true, true, true],
    );
    assert.throws(
      () => {
        cqrsCommands.route([CloseTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
    @CqrsCommand()
    class ReopenTicket extends CommandDto {
      @Field('string')
      id!: string;
    }
    // All or none: a wrong class in the list routes none of the others.
    assert.throws(
      () => {
        cqrsCommands.route([ReopenTicket, CloseTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
    assert.equal(cqrsCommands.isRouted(ReopenTicket), false);
    assert.throws(
      () => {
        cqrsCommands.route([ReopenTicket, ReopenTicket], transport);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.cqrs.duplicate-route',
    );
  });
});
