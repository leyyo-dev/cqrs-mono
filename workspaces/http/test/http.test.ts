import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asl,
  ConflictError,
  Container,
  DeveloperError,
  Field,
  ForbiddenError,
  Lifecycle,
  lifecycleExtensions,
  permissionCheck,
  provider,
  Registry,
  UnprocessableContentError,
  type HandlerContext,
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
import {
  HttpClient,
  httpClients,
  MemoryHttpClientProvider,
  type HttpClientReply,
  type HttpClientRequest,
} from '@leyyo/http';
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
  @Command()
  class CreateOrder extends CommandDto<string> {
    @Field('string') customerId!: string;
    @Field('integer') lines!: number;
  }
  return CreateOrder;
})();

const SentGet = (() => {
  @Query()
  class GetOrder extends QueryDto<OrderView> {
    @Field('string') orderId!: string;
  }
  return GetOrder;
})();

// An older copy of the contract, whose rules the handling service no longer accepts.
const SentOldCreate = (() => {
  @Command()
  class CreateOrder extends CommandDto<string> {
    @Field('string') customerId!: string;
    @Field('string') lines!: string;
  }
  return CreateOrder;
})();

const SentCancel = (() => {
  @Command()
  class CancelOrder extends CommandDto {
    @Field('string') orderId!: string;
  }
  return CancelOrder;
})();

// The handling service: the same contracts, with their handlers. CancelOrder is not served.
const HandledCreate = (() => {
  @Command()
  class CreateOrder extends CommandDto<string> {
    @Field('string') customerId!: string;
    @Field('integer') lines!: number;
  }
  return CreateOrder;
})();

const HandledGet = (() => {
  @Query()
  class GetOrder extends QueryDto<OrderView> {
    @Field('string') orderId!: string;
  }
  return GetOrder;
})();

// A command served with a permission of its own; handled here, never routed.
const HandledArchive = (() => {
  @Command()
  class ArchiveOrder extends CommandDto {
    @Field('string') orderId!: string;
  }
  return ArchiveOrder;
})();

const correlations: (string | undefined)[] = [];
// What `authorize` answers, and the calls it saw.
let isAllowed = true;
const authorized: CqrsHttpCall[] = [];
function authorize(call: CqrsHttpCall, ctx: HandlerContext): boolean {
  expect(ctx).toBeDefined();
  authorized.push(call);
  return isAllowed;
}

@CommandHandler(HandledCreate)
class CreateOrderHandler implements CommandExecutor<InstanceType<typeof HandledCreate>> {
  execute(command: InstanceType<typeof HandledCreate>): string {
    correlations.push(asl.correlationId);
    if (command.lines > 9) {
      throw new ConflictError('Too many lines', { lines: command.lines });
    }
    return `o-${command.customerId}`;
  }
}

@CommandHandler(HandledArchive)
class ArchiveOrderHandler implements CommandExecutor<InstanceType<typeof HandledArchive>> {
  execute(): void {
    // Nothing to do; the test only checks who may call it.
  }
}

@QueryHandler(HandledGet)
class GetOrderHandler implements QueryExecutor<InstanceType<typeof HandledGet>> {
  execute(query: InstanceType<typeof HandledGet>): OrderView {
    return { id: query.orderId, lines: 2 };
  }
}

/** The code of the DeveloperError a call throws. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    if (e instanceof DeveloperError) {
      return e.code;
    }
    throw e;
  }
  return undefined;
}

let memory: MemoryHttpProvider;
let lifecycle: Lifecycle;

/** An outgoing request of the client as a request of the in-memory server. */
async function serve(request: HttpClientRequest): Promise<HttpClientReply> {
  const url = new URL(request.url);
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
  new HttpClient({ name: 'orders', baseUrl: 'http://orders.test/orders-api' }).attach();
  commands.route(SentCreate, cqrsHttp('orders'));
  commands.route(SentOldCreate, cqrsHttp('orders'));
  commands.route(SentCancel, cqrsHttp('orders'));
  queries.route(SentGet, cqrsHttp('orders'));
  lifecycle = new Lifecycle({
    container: new Container({
      classes: [CreateOrderHandler, ArchiveOrderHandler, GetOrderHandler],
    }),
    registry: new Registry(),
  });
  await lifecycle.start();
});

afterAll(async () => {
  await lifecycle.stop();
  commands.$testReset();
  queries.$testReset();
  cqrsHttpReceiver.$testReset();
  httpClients.$testReset();
  httpServer.$testReset();
  provider.$testClear('http-server');
  provider.$testClear('http-client');
});

describe('[1.1] commands and queries over HTTP', () => {
  it('[1.1.1] a routed command runs the handler of the other side and answers its result', async () => {
    const id = await asl.run(
      'test',
      () => commands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 2 })),
      { correlationId: 'c-42' },
    );
    expect(id).toBe('o-c1');
    expect(correlations.at(-1)).toBe('c-42');
  });

  it('[1.1.2] a routed query answers what the handler of the other side returns', async () => {
    expect(await queries.ask(Object.assign(new SentGet(), { orderId: 'o7' }))).toEqual({
      id: 'o7',
      lines: 2,
    });
  });

  it('[1.1.3] an error of the other side comes back as its class', async () => {
    await expect(
      commands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 10 })),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('[1.1.4] data the receiver refuses comes back as 422, UnprocessableContentError', async () => {
    const reply = await memory.inject({
      method: 'POST',
      path: '/orders-api/leyyo/cqrs/commands/CreateOrder',
      body: { customerId: 'c1', lines: 'many' },
    });
    expect(reply.status).toBe(422);
    await expect(
      commands.send(Object.assign(new SentOldCreate(), { customerId: 'c1', lines: 'many' })),
    ).rejects.toBeInstanceOf(UnprocessableContentError);
  });

  it('[1.1.5] a command the other side does not serve is a CqrsMessageNotFoundError', async () => {
    await expect(
      commands.send(Object.assign(new SentCancel(), { orderId: 'o1' })),
    ).rejects.toBeInstanceOf(CqrsMessageNotFoundError);
    const reply = await memory.inject({
      method: 'POST',
      path: '/orders-api/leyyo/cqrs/queries/CreateOrder',
      body: {},
    });
    expect(reply.status).toBe(404);
  });
});

describe('[1.2] protection of the receiving side', () => {
  it('[1.2.1] serve without authorize fails with leyyo.cqrs.http.no-authorize', () => {
    const serve = cqrsHttpReceiver.serve.bind(cqrsHttpReceiver) as (served: object) => unknown;
    expect(codeOf(() => serve({ commands: [HandledCreate] }))).toBe('leyyo.cqrs.http.no-authorize');
  });

  it('[1.2.2] authorize sees every call; false answers 403 and runs no handler', async () => {
    const before = correlations.length;
    isAllowed = false;
    try {
      const reply = await memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/commands/CreateOrder',
        body: { customerId: 'c1', lines: 2 },
      });
      expect(reply.status).toBe(403);
      await expect(
        commands.send(Object.assign(new SentCreate(), { customerId: 'c1', lines: 2 })),
      ).rejects.toBeInstanceOf(ForbiddenError);
    } finally {
      isAllowed = true;
    }
    expect(correlations.length).toBe(before);
    expect(authorized.at(-1)).toMatchObject({ kind: 'command', name: 'CreateOrder' });
  });

  it('[1.2.3] a permission of a class is asked with no fallback: 403 without a hook', async () => {
    const inject = (): Promise<HttpReply> =>
      memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/commands/ArchiveOrder',
        body: { orderId: 'o1' },
      });
    expect((await inject()).status).toBe(403);
    expect(authorized.at(-1)).toMatchObject({ name: 'ArchiveOrder', permission: 'orders.archive' });
    let granted = false;
    permissionCheck.use((action) => (action === 'orders.archive' ? granted : undefined));
    try {
      expect((await inject()).status).toBe(403);
      granted = true;
      expect((await inject()).status).toBe(200);
    } finally {
      permissionCheck.$testReset();
    }
  });

  it('[1.2.4] the maintenance of the hub turns the routes off; other routes stay', async () => {
    const inject = (): Promise<HttpReply> =>
      memory.inject({
        method: 'POST',
        path: '/orders-api/leyyo/cqrs/queries/GetOrder',
        body: { orderId: 'o7' },
      });
    try {
      httpMaintenance.$testApply('on', { controller: 'OtherController' });
      expect((await inject()).status).toBe(200);
      httpMaintenance.$testApply('on', {
        controller: 'CqrsController',
        until: new Date(Date.now() + 60_000).toISOString(),
      });
      const reply = await inject();
      expect(reply.status).toBe(503);
      expect(reply.headers['Retry-After']).toBeDefined();
      httpMaintenance.$testReset();
      httpMaintenance.$testApply('on', {});
      expect((await inject()).status).toBe(503);
    } finally {
      httpMaintenance.$testReset();
    }
    expect((await inject()).status).toBe(200);
  });

  it('[1.2.5] a class without @Command() or @Query() is refused when served', () => {
    expect(codeOf(() => cqrsHttpReceiver.serve({ commands: [HandledGet] }, { authorize }))).toBe(
      'leyyo.cqrs.http.not-a-message',
    );
    expect(codeOf(() => cqrsHttpReceiver.serve({ queries: [HandledCreate] }, { authorize }))).toBe(
      'leyyo.cqrs.http.not-a-message',
    );
  });

  it('[1.2.6] the start fails when a served class has no local handler', () => {
    expect(lifecycleExtensions.list().map((e) => e.name)).toContain('leyyo.cqrs.http.served');
    expect(() => {
      cqrsHttpReceiver.checkHandlers();
    }).not.toThrow();
    // SentCancel is routed to another service, so it has no handler here.
    cqrsHttpReceiver.serve({ commands: [SentCancel] }, { authorize });
    try {
      expect(
        codeOf(() => {
          cqrsHttpReceiver.checkHandlers();
        }),
      ).toBe('leyyo.cqrs.http.no-handler');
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
