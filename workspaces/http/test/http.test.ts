import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { Lifecycle } from '@leyyo/core';
import {
  asl,
  ConflictError,
  Field,
  ForbiddenError,
  lifecycleExtensions,
  permissionCheck,
  provider,
  ValidationError,
  type HandlerContext,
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
  CqrsQueryHandler,
  type CommandExecutor,
  type CqrsReceived,
  type QueryExecutor,
} from '@leyyo/cqrs';
import { HttpClient, httpClients, type HttpClientReply, type HttpClientRequest } from '@leyyo/http';
import { MemoryHttpClientProvider } from '@leyyo/http/testing';
import { httpMaintenance, httpServer, MemoryHttpProvider, type HttpReply } from '@leyyo/server';
import {
  cqrsHttp,
  cqrsHttpReceiver,
  CqrsMessageNotFoundError,
  type CqrsHttpCall,
} from '@leyyo/cqrs-http';

interface OrderView {
  readonly id: string;
  readonly lines: number;
}

// The sending service: its copy of the contracts, routed over HTTP.
const SentCreate = (() => {
  @CqrsCommand()
  class CreateOrder extends CommandDto<string> {
    @Field('string')
    customerId!: string;
    @Field('leyyo.core.Integer')
    lines!: number;
  }
  return CreateOrder;
})();

const SentGet = (() => {
  @CqrsQuery()
  class GetOrder extends QueryDto<OrderView> {
    @Field('string')
    orderId!: string;
  }
  return GetOrder;
})();

// An older copy of the contract, whose rules the handling service no longer accepts.
const SentOldCreate = (() => {
  @CqrsCommand()
  class CreateOrder extends CommandDto<string> {
    @Field('string')
    customerId!: string;
    @Field('string')
    lines!: string;
  }
  return CreateOrder;
})();

const SentCancel = (() => {
  @CqrsCommand()
  class CancelOrder extends CommandDto {
    @Field('string')
    orderId!: string;
  }
  return CancelOrder;
})();

// The handling service: the same contracts, with their handlers. CancelOrder is not served.
const HandledCreate = (() => {
  @CqrsCommand()
  class CreateOrder extends CommandDto<string> {
    @Field('string')
    customerId!: string;
    @Field('leyyo.core.Integer')
    lines!: number;
  }
  return CreateOrder;
})();

const HandledGet = (() => {
  @CqrsQuery()
  class GetOrder extends QueryDto<OrderView> {
    @Field('string')
    orderId!: string;
  }
  return GetOrder;
})();

// A command served with a permission of its own; handled here, never routed.
const HandledArchive = (() => {
  @CqrsCommand()
  class ArchiveOrder extends CommandDto {
    @Field('string')
    orderId!: string;
  }
  return ArchiveOrder;
})();

const correlations: (string | undefined)[] = [];
// What `authorize` answers, and the calls it saw.
let isAllowed = true;
const authorized: CqrsHttpCall[] = [];
function authorize(call: CqrsHttpCall, ctx: HandlerContext): boolean {
  assert.notEqual(ctx, undefined);
  authorized.push(call);
  return isAllowed;
}

const signals: (AbortSignal | undefined)[] = [];

@CqrsCommandHandler(HandledCreate)
class CreateOrderHandler implements CommandExecutor<InstanceType<typeof HandledCreate>> {
  execute(command: InstanceType<typeof HandledCreate>, received?: CqrsReceived): string {
    correlations.push(asl.correlationId);
    signals.push(received?.signal);
    if (command.lines > 9) {
      throw new ConflictError('Too many lines', { lines: command.lines });
    }
    return `o-${command.customerId}`;
  }
}

@CqrsCommandHandler(HandledArchive)
class ArchiveOrderHandler implements CommandExecutor<InstanceType<typeof HandledArchive>> {
  execute(): void {
    // Nothing to do; the test only checks who may call it.
  }
}

@CqrsQueryHandler(HandledGet)
class GetOrderHandler implements QueryExecutor<InstanceType<typeof HandledGet>> {
  execute(query: InstanceType<typeof HandledGet>): OrderView {
    return { id: query.orderId, lines: 2 };
  }
}

let memory: MemoryHttpProvider;
let lifecycle: Lifecycle;

// The paths the clients posted to, and whether the other side answers 503 without serving.
const posted: string[] = [];
let isUnavailable = false;

/** An outgoing request of the client as a request of the in-memory server. */
async function serve(request: HttpClientRequest): Promise<HttpClientReply> {
  const url = new URL(request.url);
  posted.push(url.pathname);
  if (isUnavailable) {
    return { status: 503, headers: {}, body: new Uint8Array() };
  }
  const text =
    request.body instanceof Uint8Array && request.body.length > 0
      ? new TextDecoder().decode(request.body)
      : undefined;
  const reply: HttpReply = await memory.inject({
    // The transport only posts.
    method: 'POST',
    path: url.pathname,
    headers: request.headers,
    ...(text === undefined ? {} : { body: JSON.parse(text) as unknown }),
  });
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(reply.headers)) {
    headers[name.toLowerCase()] = typeof value === 'string' ? value : value.join(', ');
  }
  if (reply.body === undefined) {
    return { status: reply.status, headers, body: new Uint8Array() };
  }
  headers['content-type'] = 'application/json; charset=utf-8';
  return {
    status: reply.status,
    headers,
    body: new TextEncoder().encode(JSON.stringify(reply.body)),
  };
}

beforeAll(async () => {
  memory = MemoryHttpProvider.create().http({ contextPath: 'orders-api' }).attach();
  const controller = cqrsHttpReceiver.serve(
    {
      commands: [HandledCreate, { type: HandledArchive, permission: 'orders.archive' }],
      queries: [HandledGet],
    },
    { authorize },
  );
  httpServer.mount({ controllers: [controller] });
  MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(serve).attach();
  // A service of the same system: it gets the call's context and its errors are revived.
  new HttpClient({
    name: 'orders',
    baseUrl: 'https://orders.test/orders-api',
    audience: 'internal',
  }).attach();
  cqrsCommands.route(SentCreate, cqrsHttp('orders'));
  cqrsCommands.route(SentOldCreate, cqrsHttp('orders'));
  cqrsCommands.route(SentCancel, cqrsHttp('orders'));
  cqrsQueries.route(SentGet, cqrsHttp('orders'));
  lifecycle = testTool.lifecycle([CreateOrderHandler, ArchiveOrderHandler, GetOrderHandler]);
  await lifecycle.start();
});

afterAll(async () => {
  await lifecycle.stop();
  cqrsCommands.$testReset();
  cqrsQueries.$testReset();
  cqrsHttpReceiver.$testReset();
  httpClients.$testReset();
  httpServer.$testReset();
  provider.$testClear('http-server');
  provider.$testClear('http-client');
});

describe('commands and queries over HTTP', () => {
  test('[cqrs-t34] a routed command runs the handler of the other side and answers its result', async () => {
    const id = await asl.run(
      'test',
      () => cqrsCommands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 2 })),
      { correlationId: 'c-42' },
    );
    assert.equal(id, 'o-c1');
    assert.equal(correlations.at(-1), 'c-42');
  });

  test('[cqrs-t71] the handler gets the signal of the request in what it received', async () => {
    await cqrsCommands.send(Object.assign(new SentCreate(), { customerId: 'c2', lines: 1 }));
    assert.ok(signals.at(-1) instanceof AbortSignal);
  });

  test('[cqrs-t35] a routed query answers what the handler of the other side returns', async () => {
    testMatch.same(await cqrsQueries.ask(Object.assign(new SentGet(), { orderId: 'o7' })), {
      id: 'o7',
      lines: 2,
    });
  });

  test('[cqrs-t36] an error of the other side comes back as its class', async () => {
    await assert.rejects(
      cqrsCommands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 10 })),
      ConflictError,
    );
  });

  test('[cqrs-t37] data the receiver refuses comes back as 422, ValidationError with its fields', async () => {
    const reply = await memory.inject({
      method: 'POST',
      path: '/orders-api/leyyo/cqrs/commands/CreateOrder',
      body: { customerId: 'c1', lines: 'many' },
    });
    assert.equal(reply.status, 422);
    const error = await testTool.rejectionOf(
      cqrsCommands.send(Object.assign(new SentOldCreate(), { customerId: 'c1', lines: 'many' })),
    );
    assert.ok(error instanceof ValidationError);
    assert.equal(error.params['$status'], 422);
    assert.ok(error.leaves.length > 0);
  });

  test('[cqrs-t68] a POST is sent once unless the retry of its client names POST', async () => {
    const path = '/orders-api/leyyo/cqrs/commands/CreateOrder';
    const message = Object.assign(new SentCreate(), { customerId: 'c1', lines: 2 });
    new HttpClient({
      name: 'orders-retry',
      baseUrl: 'https://orders.test/orders-api',
      audience: 'internal',
      retry: { times: 1, methods: ['POST'], delayMs: 1 },
    }).attach();
    isUnavailable = true;
    try {
      const before = posted.filter((p) => p === path).length;
      await assert.rejects(cqrsCommands.send(message));
      assert.equal(posted.filter((p) => p === path).length, before + 1);
      await assert.rejects(
        cqrsHttp('orders-retry').send(message, { name: 'CreateOrder', isQuery: false }),
      );
      assert.equal(posted.filter((p) => p === path).length, before + 3);
    } finally {
      isUnavailable = false;
    }
  });

  test('[cqrs-t38] a command the other side does not serve is a CqrsMessageNotFoundError', async () => {
    await assert.rejects(
      cqrsCommands.send(Object.assign(new SentCancel(), { orderId: 'o1' })),
      CqrsMessageNotFoundError,
    );
    const reply = await memory.inject({
      method: 'POST',
      path: '/orders-api/leyyo/cqrs/queries/CreateOrder',
      body: {},
    });
    assert.equal(reply.status, 404);
  });
});

describe('protection of the receiving side', () => {
  test('[cqrs-t39] serve without authorize fails with leyyo.cqrs.http.no-authorize', () => {
    const serve = cqrsHttpReceiver.serve.bind(cqrsHttpReceiver) as (served: object) => unknown;
    assert.equal(
      testTool.codeOf(() => serve({ commands: [HandledCreate] })),
      'leyyo.cqrs.http.no-authorize',
    );
  });

  test('[cqrs-t80] an answer of authorize that is not true refuses, a truthy object too', async () => {
    const before = correlations.length;
    isAllowed = { allowed: false } as unknown as boolean;
    try {
      const reply = await memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/commands/CreateOrder',
        body: { customerId: 'c1', lines: 2 },
      });
      assert.equal(reply.status, 403);
    } finally {
      isAllowed = true;
    }
    assert.equal(correlations.length, before);
  });

  test('[cqrs-t40] authorize sees every call; false answers 403 and runs no handler', async () => {
    const before = correlations.length;
    isAllowed = false;
    try {
      const reply = await memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/commands/CreateOrder',
        body: { customerId: 'c1', lines: 2 },
      });
      assert.equal(reply.status, 403);
      await assert.rejects(
        cqrsCommands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 2 })),
        ForbiddenError,
      );
    } finally {
      isAllowed = true;
    }
    assert.equal(correlations.length, before);
    testMatch.like(authorized.at(-1), { kind: 'command', name: 'CreateOrder' });
  });

  test('[cqrs-t41] a permission of a class is asked with no fallback: 403 without a hook', async () => {
    const inject = (): Promise<HttpReply> =>
      memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/commands/ArchiveOrder',
        body: { orderId: 'o1' },
      });
    assert.equal((await inject()).status, 403);
    testMatch.like(authorized.at(-1), { name: 'ArchiveOrder', permission: 'orders.archive' });
    let granted = false;
    permissionCheck.use((action) => (action === 'orders.archive' ? granted : undefined));
    try {
      assert.equal((await inject()).status, 403);
      granted = true;
      assert.equal((await inject()).status, 200);
    } finally {
      permissionCheck.$testReset();
    }
  });

  test('[cqrs-t42] the maintenance of the hub turns the routes off; other routes stay', async () => {
    const inject = (): Promise<HttpReply> =>
      memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/queries/GetOrder',
        body: { orderId: 'o7' },
      });
    try {
      httpMaintenance.$testApply('on', { controller: 'OtherController' });
      assert.equal((await inject()).status, 200);
      httpMaintenance.$testApply('on', {
        controller: 'CqrsController',
        until: new Date(Date.now() + 60_000).toISOString(),
      });
      const reply = await inject();
      assert.equal(reply.status, 503);
      assert.notEqual(reply.headers['Retry-After'], undefined);
      httpMaintenance.$testReset();
      httpMaintenance.$testApply('on', {});
      assert.equal((await inject()).status, 503);
    } finally {
      httpMaintenance.$testReset();
    }
    assert.equal((await inject()).status, 200);
  });

  test('[cqrs-t43] a class without @CqrsCommand() or @CqrsQuery() is refused when served', () => {
    assert.equal(
      testTool.codeOf(() => cqrsHttpReceiver.serve({ commands: [HandledGet] }, { authorize })),
      'leyyo.cqrs.http.not-a-message',
    );
    assert.equal(
      testTool.codeOf(() => cqrsHttpReceiver.serve({ queries: [HandledCreate] }, { authorize })),
      'leyyo.cqrs.http.not-a-message',
    );
  });

  test('[cqrs-t67] two classes of one name are never served: the path names a class by its name', () => {
    // SentCreate is another class named CreateOrder, as HandledCreate that is served already.
    assert.equal(
      testTool.codeOf(() => cqrsHttpReceiver.serve({ commands: [SentCreate] }, { authorize })),
      'leyyo.cqrs.http.duplicate-name',
    );
    assert.doesNotThrow(() => cqrsHttpReceiver.serve({ commands: [HandledCreate] }, { authorize }));
  });

  test('[cqrs-t44] the start fails when a served class has no local handler', () => {
    assert.ok(
      lifecycleExtensions
        .list()
        .map((e) => e.name)
        .includes('leyyo.cqrs.http.served'),
    );
    assert.doesNotThrow(() => {
      cqrsHttpReceiver.checkHandlers();
    });
    // SentCancel is routed to another service, so it has no handler here.
    cqrsHttpReceiver.serve({ commands: [SentCancel] }, { authorize });
    try {
      assert.equal(
        testTool.codeOf(() => {
          cqrsHttpReceiver.checkHandlers();
        }),
        'leyyo.cqrs.http.no-handler',
      );
    } finally {
      cqrsHttpReceiver.$testReset();
      cqrsHttpReceiver.serve(
        {
          commands: [HandledCreate, { type: HandledArchive, permission: 'orders.archive' }],
          queries: [HandledGet],
        },
        { authorize },
      );
    }
  });
});
