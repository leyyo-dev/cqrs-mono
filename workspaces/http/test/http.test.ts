import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asl,
  ConflictError,
  Container,
  Field,
  Lifecycle,
  provider,
  Registry,
  UnprocessableContentError,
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
import { httpServer, MemoryHttpProvider, type HttpReply } from '@leyyo/server';
import { cqrsHttp, cqrsHttpReceiver, CqrsMessageNotFoundError } from '@leyyo/cqrs-http';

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

const correlations: (string | undefined)[] = [];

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

@QueryHandler(HandledGet)
class GetOrderHandler implements QueryExecutor<InstanceType<typeof HandledGet>> {
  execute(query: InstanceType<typeof HandledGet>): OrderView {
    return { id: query.orderId, lines: 2 };
  }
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
  const controller = cqrsHttpReceiver.serve({ commands: [HandledCreate], queries: [HandledGet] });
  httpServer.mount({ controllers: [controller] });
  MemoryHttpClientProvider.create().client({ timeoutMs: 1000 }).handle(serve).attach();
  new HttpClient({ name: 'orders', baseUrl: 'http://orders.test/orders-api' }).attach();
  commands.route(SentCreate, cqrsHttp('orders'));
  commands.route(SentOldCreate, cqrsHttp('orders'));
  commands.route(SentCancel, cqrsHttp('orders'));
  queries.route(SentGet, cqrsHttp('orders'));
  lifecycle = new Lifecycle({
    container: new Container({ classes: [CreateOrderHandler, GetOrderHandler] }),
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
