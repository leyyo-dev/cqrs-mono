# leyyo/cqrs-mono design

Status: 2026-11-14. The packages are built; the open work is in `todo.md`.

## 1. Goal and scope

Commands and queries apart from each other (CQRS without event sourcing): a command is something
to do, which may change state and returns at most one value; a query only reads and returns its
answer. Each class has exactly one handler, which the container creates like a service. Event
sourcing stays leyyo/common-mono's todo [15].
Sagas (a business process over several services, one command per step, with compensating
commands) live in leyyo/flow-mono (`@leyyo/flow-saga`, 2026-11-18; moved from leyyo/saga-mono on 2026-11-25): each step is sent with
`cqrsCommands.send`, so it may be routed through a transport of this repository.

The base package was `@leyyo/app-cqrs` of leyyo/app-mono (2026-11-13). It moved here on
2026-11-14 (the user's decision), as `@leyyo/cqrs`, so the transports that carry a command to
another service live next to it; the old package is deleted, not deprecated.

## 2. Packages

| Package             | Holds                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `@leyyo/cqrs`       | the decorators, the two buses (`cqrsCommands`, `cqrsQueries`), the start checks, the routes |
| `@leyyo/cqrs-queue` | the queue transport: `cqrsQueue` and `cqrsQueueWorker`, on `@leyyo/queue`                   |
| `@leyyo/cqrs-http`  | the HTTP transport: `cqrsHttp` on `@leyyo/http`, `cqrsHttpReceiver` on `@leyyo/server`      |

## 3. Decisions

- `cqrsCommands.send` and `cqrsQueries.ask` stay the one call, wherever the handler is. The application
  routes a class to a transport once, before the start (`cqrsCommands.route(CreateOrder,
transport)`); the sender's code does not change.
- A routed call is validated on the sending side first (an invalid one never leaves) and again on
  the receiving side, which casts the JSON fields back into the class.
- The start checks: a routed class needs no local handler; a class both routed and handled in one
  service is `leyyo.cqrs.routed-and-handled`; every other `@CqrsCommand` / `@CqrsQuery` class still needs
  its handler.
- Queries are routed the same way as commands; only a transport that brings an answer back
  carries them (`canCarryQueries`): HTTP does, a queue does not (`leyyo.cqrs.transport-kind`).
- Through a queue, `send` answers the id of the job; over HTTP, what the handler returned. The
  types do not tell them apart (the user, 2026-11-26): a class keeps the result of its handler in
  `CommandDto<R>`, and the route decides; the documentation says it.
- Request and reply over a queue (the user, 2026-11-26): a route with `reply` adds the header
  `Reply-To` to its jobs; the worker answers on that queue with the result or a refusal (a 4xx
  error, a `DeveloperError`), named by the job id, and a refusal ends the job without another try;
  a runtime failure is tried again and answered only when a try succeeds or refuses.
  `cqrsQueueReplies(queue, handle)` takes the replies in the sending service, on any of its pods,
  so a reply survives a pod that stops; nothing waits in memory. A step of a `@leyyo/flow-saga`
  saga waits for one with `awaitReply`, and the handler hands it on with `sagas.reply(reply)`. The
  `params` of a refusal leave out the error's own `$` fields (its status).
- A reply never repeats its command (cqrs-mono-queue-2, 2026-12-24): after the handler ended, only
  the add of the reply is tried again (30 seconds), then the job completes with an error in the log.
  Failing the job would run the handler again, and `@leyyo/queue` has no way to fail a job for good
  after a server error. What stays open is a crash or a lost lock between the handler and the end of
  the job; closing it needs the outcome in a store both pods read (a record in the command's own
  transaction, or an outbox for the reply), which the package does not have.
- `route` takes a list of classes (the user, 2026-11-26), e.g. `cqrsCommands.route([A, B], transport)`;
  every class is checked before any is routed, and a whole contracts package is not routed at
  once, so what leaves a service stays visible in its code.
- The receiving side never runs a handler itself: `cqrsCommands.receive(Class, data)` runs it through
  the bus, so validation, the transaction, the log line, the metrics and the span are the same as
  for a local call.
- A queue carries no caller: `cqrsQueueWorker` trusts the publishers of its queue unless it is
  given `authorize`, asked before the handler of every job (`false` is `ForbiddenError`). The
  job's `dataVersion` goes on to the handler (`CqrsReceived`).
- A route gives its jobs own headers with `job.headers` of `cqrsQueue` (2026-11-25), so a sender
  can name itself for `authorize`; nothing else of the call travels. A header is a claim, not a
  proof: no token goes into a job, which would sit in the queue's store and could expire before
  the last retry. The writers of a queue are kept to its policy.
- The HTTP endpoints are `POST /leyyo/cqrs/commands/{Name}` and `/leyyo/cqrs/queries/{Name}` below
  the context path, served by a controller whose FQN is in Leyyo's scope; only the classes the
  service names are served (`cqrsHttpReceiver.serve`), another name is 404.
- The endpoints run commands that change state, so they are never open: `serve` requires
  `authorize` (`leyyo.cqrs.http.no-authorize` without it), asked before every call (`false` is
  403), and a served class may name a permission of its own, asked of `permissionCheck` with no
  fallback (403 without a security hook). A served class must be `@CqrsCommand()` / `@CqrsQuery()`
  (`leyyo.cqrs.http.not-a-message`) and have its local handler at start
  (`leyyo.cqrs.http.no-handler`).
- The maintenance of `@leyyo/server` never turns off a controller whose FQN is in Leyyo's scope
  (the probes, the metrics); the receiving side asks it itself, as for an application controller
  named `CqrsController`, so a maintenance command turns these routes off (503).
- The command and query classes live in the handling service's `{name}-contracts` package (the
  leyyo `mon` rule), as its gRPC contracts do: both sides import the same class with the same
  field rules. They are named by their class name on the wire, so a name is used once per service.
