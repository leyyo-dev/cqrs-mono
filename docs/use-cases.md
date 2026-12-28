# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of leyyo/common-mono's `todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings to a team, and why it is shaped this way.

## Every command is validated, logged, counted, traced and run in a transaction (2026-11-13)

**Situation.** A team moves its write logic into command handlers. Soon every handler starts with
the same lines: check the input, open a transaction, log the call with its duration, count it for
the dashboard, open a span. Some handlers forget one of them, and the one that forgot the
transaction is found in production.

**In NestJS.** `@nestjs/cqrs` gives `CommandBus.execute` and `QueryBus.execute`, but the bus does
nothing around the handler: the `ValidationPipe` runs on controllers, not on the bus, so a command
built in code is never checked; there is no transaction, no log line, no metric and no span. Teams
write a base handler class or wrap the bus by hand, and each team does it differently.

**What Leyyo offers.** `cqrsCommands.send` and `cqrsQueries.ask` validate the message with the field rules
of its class, run the handler (inside the application's transaction when the handler asks for
one), write one log line, count the call and open a span:

```ts
cqrsCommands.configure({ transaction: (work) => database.transaction(work) });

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

const id = await cqrsCommands.send(Object.assign(new CreateOrder(), { customerId: 'c-1' }));
```

**What it brings.**

- An invalid command never reaches its handler (`ValidationError`, counted as `invalid`).
- The metrics `cqrs_commands_total{name, result}` and `cqrs_command_duration_seconds{name}` (and
  the query pair) show on `/infra/metrics` once `@leyyo/app-infra` is imported; with
  `@leyyo/app-otel` every call is a span `command CreateOrder`, a child of the caller's span.
- The transaction is one flag on the handler, not code in it; queries never take part in one.
- `CommandDto<R>` carries the result type, so `cqrsCommands.send` returns `string` here and
  `CommandExecutor<C>` checks the handler's `execute` against it.

**Why it is shaped this way.** The package opens no transaction itself: the application says once
how one runs, so the same handlers work on any data source. The log line carries only the error's
name on failure; the error is logged once, by whoever handles it.

**cqrs-u4**

## Missing handlers fail the start, not the first call (2026-11-13)

**Situation.** A command class is added to a contracts package, but its handler is not written yet,
or a second handler for the same class is added by mistake. The service starts fine and fails at
the first call, maybe days later.

**In NestJS.** `@nestjs/cqrs` throws `CommandHandlerNotFoundException` when the command is
executed. A second handler for one class silently replaces the first.

**What Leyyo offers.** After the bootstrap hooks the lifecycle checks every `@CqrsCommand()` and
`@CqrsQuery()` class and every handler, and refuses to start with a `DeveloperError`:
`leyyo.cqrs.no-handler`, `duplicate-handler`, `not-a-message`, `no-execute`, or `no-transaction`
when a handler asks for a transaction and none is configured. Each error carries a `fix` with the
code to write.

**What it brings.**

- A wrong setup fails in CI or on the developer's machine, never on the first request in
  production.
- One handler per class is a rule the framework keeps, not a convention.

**cqrs-u5**

## One call wherever the handler is: routes to transports (2026-11-14)

**Situation.** A command first runs in the same service. Later the order logic moves to its own
service. Every caller of the command now has to change: an HTTP client here, a queue producer
there, each with its own validation and error handling.

**In NestJS.** The in-process bus and the microservice clients are two APIs: `CommandBus.execute`
inside, `ClientProxy.send` / `emit` to another service. Moving a handler means rewriting the
callers, and the command is no longer validated on the sending side unless the team adds it.

**What Leyyo offers.** The caller keeps calling `cqrsCommands.send`. The application routes the class
to a transport once, before the start; the class itself comes from the handling service's
`{name}-contracts` package:

```ts
import { cqrsCommands, cqrsQueries } from '@leyyo/cqrs';
import { cqrsHttp } from '@leyyo/cqrs-http';
import { cqrsQueue } from '@leyyo/cqrs-queue';
import { CreateOrder, GetOrder, ShipOrder } from '@leyyo/orders-contracts';

cqrsCommands.route(ShipOrder, cqrsQueue('orders.ship-order')); // send answers the id of the job
cqrsCommands.route(CreateOrder, cqrsHttp('orders')); // send answers what the handler returned
cqrsQueries.route(GetOrder, cqrsHttp('orders'));
```

**What it brings.**

- Moving a handler to another service changes one line at start, not every caller.
- A routed call is validated on the sending side first (an invalid one never leaves) and again on
  the receiving side, with the same field rules from the same class.
- A routed call is logged, counted and traced like a local one, with `transport` instead of
  `handler` in its line.
- The start checks cover routes too: a class both routed and handled in one service is
  `leyyo.cqrs.routed-and-handled`, a class routed twice `leyyo.cqrs.duplicate-route`, a query
  routed to a queue `leyyo.cqrs.transport-kind`.

**Why it is shaped this way.** The receiving side never runs a handler itself: it calls
`cqrsCommands.receive(Class, data)`, so validation, the transaction, the log line, the metrics and the
span are the same as for a local call. A transport is any `CqrsTransport` (`tech`,
`canCarryQueries`, `send`); only a transport that brings an answer back carries queries.

**cqrs-u6**

## Commands through a job queue, with a check of who sent them (2026-11-14)

**Situation.** Shipping an order is slow and must survive a restart, so the command should go
through a job queue with retries. But a queue carries no caller: whoever can write to the queue
can make the handler run.

**In NestJS.** A team puts a `@nestjs/bullmq` producer on one side and a `@Processor` on the other,
and calls the handler from the processor by hand. Validation, the transaction and the logging of
the bus are skipped unless repeated in the processor, and nothing asks who added the job.

**What Leyyo offers.** `cqrsQueueWorker` makes the worker of the queue in the handling service; it
runs every job through the local handler, and `authorize` decides first:

```ts
import { cqrsCommands } from '@leyyo/cqrs';
import { cqrsQueue, cqrsQueueWorker } from '@leyyo/cqrs-queue';
import { ShipOrder } from '@leyyo/orders-contracts';

// the sending service
cqrsCommands.route(
  ShipOrder,
  cqrsQueue({ queue: 'orders.ship-order', job: { headers: { Caller: 'sales-service' } } }),
);

// the handling service
cqrsQueueWorker(ShipOrder, 'orders.ship-order', {
  concurrency: 5,
  authorize: (call) => call.headers['Caller'] === 'sales-service',
});
```

**What it brings.**

- The same handler serves local calls and queued jobs, with the same rules.
- Data that fails the field rules fails the job at once (`ValidationError`); an error of the
  handler is a failed try, retried as the queue says.
- The job keeps the correlation id of the call that sent it.
- It runs on every driver of `@leyyo/queue`. So far it ran on the memory queue and on pg-boss;
  BullMQ and SQS are not tried yet (todo [1]).

**Why it is shaped this way.** Without `authorize` the publishers of the queue are trusted and the
command runs as the system; the README says to keep the writers of the queue to the services of
its policy. The sender names itself with `job.headers` of its route (2026-11-25); a header is a
claim, not a proof, so no token travels in a job (it would sit in the queue's store and expire
before the last retry). Queries cannot go through a queue, since no answer comes back.

**cqrs-u7**

## Commands and queries over HTTP, never open (2026-11-14)

**Situation.** Another service needs the answer of a command right away (the id of a new order), or
needs to ask a query. Each team writes a controller per command, maps the body, calls the handler
and maps the errors back.

**In NestJS.** One controller method per command, or a `@MessagePattern` with a request/reply
transport; the error classes of the other side come back as plain objects unless the team writes
a filter and a mapper on both sides. Nothing forces the endpoint to check its caller.

**What Leyyo offers.** The sending side routes with `cqrsHttp('orders')`; the handling side names
the classes it serves, and must say who may call them:

```ts
import { AUTH_SCHEME } from '@leyyo/core';
import { cqrsHttpReceiver } from '@leyyo/cqrs-http';
import { CancelOrder, CreateOrder, GetOrder } from '@leyyo/orders-contracts';

cqrsHttpReceiver.serve(
  {
    commands: [CreateOrder, { type: CancelOrder, permission: 'orders.cancel' }],
    queries: [GetOrder],
  },
  { authorize: (call, ctx) => ctx.find(AUTH_SCHEME) === 'jwt' },
);
```

**What it brings.**

- No controller to write: `POST /leyyo/cqrs/commands/{Name}` and `/leyyo/cqrs/queries/{Name}`
  serve only the classes named; another name is 404 `CqrsMessageNotFoundError`.
- `authorize` is required (`leyyo.cqrs.http.no-authorize` without it); a class may also need a
  permission, asked of `permissionCheck` with no fallback, so it is 403 without a security hook.
- Errors of the other side come back as their classes (`ConflictError`, a registered error of the
  contracts package, `ValidationError` with the refused fields for data refused there).
- The maintenance commands of the hub turn these routes off like the application's own (503
  `RouteMaintenanceError`); the probes and the metrics stay on.

**Why it is shaped this way.** The endpoints run commands that change state, so an open one is
never the default: a service that trusts every caller writes `authorize: () => true` and says so.
A served class must have its local handler at start (`leyyo.cqrs.http.no-handler`).

**cqrs-u8**

## The data version of a queued command reaches the handler (2026-11-14)

**Situation.** A command's fields change while old jobs still wait in the queue. The handler must
know which shape the sender meant.

**In NestJS.** Nothing carries a version; teams add a field to the payload by hand.

**What Leyyo offers.** The sender sets `dataVersion` in the job options of `cqrsQueue`; the handler
receives it as the second argument of `execute` (`CqrsReceived`). A local call gives `{}`.

```ts
async execute(command: ShipOrder, received: CqrsReceived): Promise<void> {
  if (received.dataVersion === 1) { /* the old shape */ }
}
```

**What it brings.**

- A breaking change of a command can roll out while old jobs drain, without a second queue.
- The fields are still validated with the current class.

**cqrs-u9**

## No failed jobs while the service starts or stops (2026-11-14)

**Situation.** A queue worker starts at bootstrap and may take a job before the command handlers
are mounted; at shutdown the handlers may be forgotten while a worker still runs a job. Both end
as failed jobs that nobody can explain.

**In NestJS.** The order of module init and of `onModuleDestroy` across modules decides it; teams
find out under load.

**What Leyyo offers.** A message received before the handlers are mounted waits for them, and a
host can hold the handlers past the drain (`cqrsLifecycle.hold()` / `.release()`).
`@leyyo/cqrs-queue` does it on import (`CqrsQueueHost`): the handlers stay until the workers of the
queues stopped.

**What it brings.**

- Deploys and scale-downs do not leave `leyyo.cqrs.unknown-message` failures behind.
- Nothing to write in the application; importing the transport is enough.

**cqrs-u10**

## The result of a queued command: a reply queue (2026-11-26)

**Situation.** A command through a queue answers only the id of its job, while the sender needs
the handler's result (the id of a payment), and a pod that waits for it in memory may stop before
it comes.

**What Leyyo offers.** `cqrsQueue({ queue, reply: 'payments.replies' })`: the worker of the other
service answers on the reply queue with the result or the refusal, named by the job id that
`cqrsCommands.send` answered; `cqrsQueueReplies('payments.replies', handle)` hands each reply to the
sending service on whichever pod takes it. A refusal is answered once and not tried again; a
runtime failure is tried again first. The same round trip runs on the memory queue, BullMQ
(`ly-redis`) and SQS (`ly-elasticmq`).

**In NestJS.** `@MessagePattern` with `ClientProxy.send` waits in memory over a transport; a reply
of a pod that stopped is lost.

**What it brings.** Results of queued commands that survive restarts, and sagas that wait for them.

**cqrs-u11** cqrs-t59, cqrs-t60, cqrs-t64, cqrs-t65

## Routing every class of a contract in one call (2026-11-26)

**Situation.** A service sends ten commands of another service's contracts and routes each one
with the same transport.

**What Leyyo offers.** `cqrsCommands.route([CreateOrder, CancelOrder, ShipOrder], cqrsHttp('orders'))`
and `cqrsQueries.route([...], transport)`: one call per transport, each class checked and refused
twice as before.

**What it brings.** Short setup, with what leaves the service still named in its code.

**cqrs-u62** cqrs-t58

## At parity with NestJS

- `@CqrsCommand` / `@CqrsQuery` with one handler each, and the two buses: `@nestjs/cqrs` has the same
  shape (`@CommandHandler`, `@QueryHandler`, `CommandBus`, `QueryBus`).
- Events: Leyyo has no event bus in this package on purpose. A handler publishes through the
  outbox of an entity (in the same transaction), a broker producer of leyyo/broker-mono, or
  `localEvents` of `@leyyo/app-events`. `@nestjs/cqrs` has an `EventBus` and in-process sagas.

**cqrs-u12**
