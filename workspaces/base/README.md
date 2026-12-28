<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
 ░███████  ░████████░██░████░███████
░██    ░██░██    ░██░███   ░██
░██       ░██    ░██░██     ░███████
░██    ░██░██   ░███░██           ░██
 ░███████  ░█████░██░██     ░███████
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 cqrs
🟩 command
🟩 query
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cqrs

Commands and queries, apart from each other. A command is something to do: it may change state
and returns at most one value (the id of a new record). A query only reads and returns its
answer. Each has exactly one handler, which the container creates like a service.

```ts
import { Field, inject } from '@leyyo/core';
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
  type QueryExecutor,
} from '@leyyo/cqrs';

@CqrsCommand()
export class CreateOrder extends CommandDto<string> {
  @Field('string')
  customerId!: string;
}

@CqrsCommandHandler(CreateOrder, { transaction: true })
export class CreateOrderHandler implements CommandExecutor<CreateOrder> {
  private readonly _orders = inject(OrderRepo);
  async execute(command: CreateOrder): Promise<string> {
    return (await this._orders.insert({ customerId: command.customerId })).id;
  }
}

@CqrsQuery()
export class GetOrder extends QueryDto<Order | undefined> {
  @Field('string')
  orderId!: string;
}

@CqrsQueryHandler(GetOrder)
export class GetOrderHandler implements QueryExecutor<GetOrder> {
  private readonly _orders = inject(OrderRepo);
  execute(query: GetOrder): Promise<Order | undefined> {
    return this._orders.find(query.orderId);
  }
}

const id = await cqrsCommands.send(Object.assign(new CreateOrder(), { customerId: 'c-1' })); // string
const order = await cqrsQueries.ask(Object.assign(new GetOrder(), { orderId: id })); // Order | undefined
```

- `CommandDto<R>` and `QueryDto<R>` carry the result type only; they add no field and no code.
  `CommandExecutor<C>` and `QueryExecutor<Q>` check the handler's `execute` against it.
- At start (after the bootstrap hooks) the lifecycle finds the handlers: a command or query class
  with no handler, a second handler, a handler of a class without `@CqrsCommand()` / `@CqrsQuery()`, a
  handler without `execute`, or `{ transaction: true }` without a configured transaction fails
  the start (`DeveloperError` `leyyo.cqrs.no-handler`, `duplicate-handler`, `not-a-message`,
  `no-execute`, `no-transaction`). Sending a message without a handler, before the start or a
  plain object, is `leyyo.cqrs.unknown-message`. A message received from a transport while the
  application starts (a queue's worker that starts at bootstrap) waits until the handlers are
  mounted. After the drain the handlers are forgotten, unless a host holds them
  (`cqrsLifecycle.hold()` / `.release()`): `@leyyo/cqrs-queue` holds them until the workers of
  the queues stopped at shutdown.
- A call runs in the context of the caller (its correlation id, its user): the message is
  validated with the field rules of its class first (`ValidationError` of `@leyyo/core`, the
  handler is not called), then the handler runs. Every call writes a line (`info` for commands,
  `debug` for queries) with the message name, the handler and the duration; a failure adds only
  the error name, the error itself is logged once by whoever handles it.
- The calls are counted through `metricFactory` of `@leyyo/core`; `@leyyo/app-infra` plugs into
  it when the application imports it, so they show on `/infra/metrics`:
  `cqrs_commands_total{name, result}`, `cqrs_command_duration_seconds{name}`,
  `cqrs_queries_total{name, result}`, `cqrs_query_duration_seconds{name}`; `result` is `ok`,
  `invalid` (the field rules refused it) or `failed`. Labels hold the class name, never the
  fields (cqrs-t26). With a tracer (`@leyyo/app-otel`) every call in a context runs in a span of its own,
  `command CreateOrder`, a child of the caller's span.

## Transactions

The package opens no transaction itself. The application tells it once how one runs; the
handlers marked `{ transaction: true }` then run inside it, after the validation:

```ts
// `database` stands for the data source of the application and its own transaction call.
cqrsCommands.configure({ transaction: (work) => database.transaction(work) });
```

The function calls `work` inside a transaction, commits when it resolves and rolls back when it
rejects. Queries never take part in one (cqrs-t66).

## Events

There is no event bus here. A command handler publishes what happened through the existing ways:
the outbox of an entity (written in the same transaction as the record), a broker producer of
leyyo/broker-mono, or `localEvents` of `@leyyo/app-events` for the parts of the same process.

## Another service

A command (or a query) may be handled by another service. The service that sends it routes its
class to a transport once, before the start; `cqrsCommands.send` then validates it here and hands it
to the transport instead of a local handler:

```ts
import { cqrsCommands, cqrsQueries } from '@leyyo/cqrs';
import { cqrsQueue } from '@leyyo/cqrs-queue';
import { cqrsHttp } from '@leyyo/cqrs-http';
import { CancelOrder, CreateOrder, GetOrder, ShipOrder } from '@leyyo/orders-contracts';

cqrsCommands.route(ShipOrder, cqrsQueue('orders.ship-order')); // send answers the id of the job
cqrsCommands.route([CreateOrder, CancelOrder], cqrsHttp('orders')); // a list: each class
cqrsQueries.route(GetOrder, cqrsHttp('orders'));
```

- The transports are packages of their own: `@leyyo/cqrs-queue` (a job queue of `@leyyo/queue`,
  commands only, since no answer comes back) and `@leyyo/cqrs-http` (an `HttpClient` of
  `@leyyo/http` to the endpoints of `@leyyo/server`). The receiving side of each runs the local
  handler with `cqrsCommands.receive(Class, data, received?)` (`cqrsQueries.receive`), so the field rules,
  the transaction, the log line, the metrics and the span apply there as for a local call.
  `received` (`CqrsReceived`: the `dataVersion` the sender wrote, and the `signal` of the call,
  aborted when the caller left, the job's time ran out or its lease was lost, never because the
  worker or the server stops) reaches the handler as the second argument of `execute`; a local call
  gives `{}`. It is `callSignal.signal` of `@leyyo/core`, so an outgoing call given no signal ends
  with it too.
- At start a routed class needs no handler; a routed class with a handler in the same service
  fails the start (`leyyo.cqrs.routed-and-handled`): it is handled in one place. A class routed
  twice is `leyyo.cqrs.duplicate-route`, a query routed to a transport without answers
  `leyyo.cqrs.transport-kind`.
- The sending service routes every command and query class it imports: one with neither a
  handler nor a route fails the start (`leyyo.cqrs.no-handler`).
- A routed call writes its line with `transport` (`queue`, `http`) instead of `handler`, and is
  counted and traced as a local one; its errors are those the transport throws.
- A transport is any `CqrsTransport` (`tech`, `canCarryQueries`, `send(message, { name,
isQuery })`).

### Where the classes live

The command and query classes of a service are its contract with the services that call it:
they live in the handling service's `{name}-contracts` package (the leyyo `mon` rule), like its
gRPC contracts, so both sides import the same class with the same field rules. The handler stays
in the service; the sending service imports only the class and routes it. Over HTTP a class is
named by its class name (`/leyyo/cqrs/commands/CreateOrder`), so `cqrsHttpReceiver.serve` of
`@leyyo/cqrs-http` never serves two classes of one name (`leyyo.cqrs.http.duplicate-name`, cqrs-t67).
