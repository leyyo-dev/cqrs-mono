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

 ░████████░██    ░██ ░███████ ░██    ░██ ░███████
░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██    ░██░██    ░██░█████████░██    ░██░█████████
░██   ░███░██   ░███░██       ░██   ░███░██
 ░█████░██ ░█████░██ ░███████  ░█████░██ ░███████
       ░██
       ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 cqrs
🟩 command
🟩 queue
🟩 jobs
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cqrs-queue

Commands of `@leyyo/cqrs` through a job queue of `@leyyo/queue`: the sending service routes a
command class to a queue, the handling service runs the jobs of that queue with the local handler
of the class.

```bash
npm install @leyyo/core @leyyo/cqrs @leyyo/queue @leyyo/cqrs-queue
```

## Sending

```ts
import { cqrsCommands } from '@leyyo/cqrs';
import { cqrsQueue } from '@leyyo/cqrs-queue';
import { ShipOrder } from '@leyyo/orders-contracts';

cqrsCommands.route(ShipOrder, cqrsQueue('orders.ship-order'));

const jobId = await cqrsCommands.send(Object.assign(new ShipOrder(), { orderId }));
```

- Every command sent is validated here, then added as a job of the queue with its fields as JSON,
  on the `main` connection; `{ queue, connection, job }` names another connection and the options
  of the jobs (`priority`, `delayMs`, `retries`, `retryDelayMs`, `isBackoff`, `dataVersion`,
  `headers`). The queue may be given by its policy (`MessagingPolicy` of `@leyyo/core`).
- `job.headers` are own headers of every job of the route, e.g. the name of the sending service
  for `authorize` of the worker (see Handling). The connection writes `content-type`, the
  correlation id and `data-version` itself; a route that names one of them fails at the first send
  (`leyyo.queue.reserved-header`). Nothing else of the call travels: no token, no headers of an
  HTTP request that led to it.
- `send` resolves with the id of the job once it is added; the handler runs later, in the other
  service, and what it returns goes nowhere. A command meant for a queue therefore returns nothing
  (`extends CommandDto`), or the caller reads the answer as the job id.
- The job keeps the correlation id of the call (the job runs in an `event` context with it).
- Queries cannot go through a queue (`leyyo.cqrs.transport-kind`): no answer comes back.

## Replies

```ts
import { cqrsQueue, cqrsQueueReplies } from '@leyyo/cqrs-queue';

cqrsCommands.route(
  ChargeCard,
  cqrsQueue({ queue: 'payments.charge-card', reply: 'payments.replies' }),
);
// A step of a @leyyo/flow-saga saga with `awaitReply` waits for it:
cqrsQueueReplies('payments.replies', (reply) => sagas.reply(reply));

const jobId = await cqrsCommands.send(charge); // the reply names this job id
```

- A route with `reply` adds the headers `Reply-To` and `Reply-Id` (an id per command) to its jobs. The worker of the other service
  answers on that queue with `{ jobId, command, result }`, or, for a refusal (a 4xx error but
  408 and 429, a `DeveloperError`), with `{ jobId, command, error }`, whose `error` holds the
  `name`, `message` and `params` (without the error's own `$` fields) of the refusal,
  which ends the job without another try. A runtime failure is tried again as the queue says and
  answered only when a try succeeds or refuses: a job that fails for good sends no reply, so the
  sender waits with a timeout (`waitFor.timeoutMs` of a saga step).
- `cqrsQueueReplies(queue, handle, { connection?, concurrency? })` makes the `@Worker` that takes
  the replies in the sending service, on whichever of its pods; nothing waits in memory, so a
  reply survives a pod that stops. An error of `handle` fails the try, tried again as the queue
  says.
- A reply can arrive before `cqrsCommands.send` has resolved: a fast worker answers while the job id
  is still on its way back to the sender, so a `handle` that matches `jobId` against ids recorded
  after `await send` misses it. A saga step with `awaitReply` keeps such early replies; a `handle`
  of its own keeps an unmatched reply for a short time (or throws for it, so the queue gives it
  again after its retry delay) instead of dropping it.
- The worker answers on its own connection: both services share the queue system.
- Once the handler ended, a reply that cannot be added never runs it again. The add alone is tried
  again for about 30 seconds (waits from 250 ms, doubling up to 5 seconds), under one key per job
  (`reply:<queue>:<jobId>`, on drivers with unique keys; SQS has none). If the queue still does not
  take it, the job ends as completed, the error log line `a command ran, but its reply could not be added`
  names the job, and the sender gets no reply: its timeout has to ask what became of the
  command, not assume that it failed. The same holds for a result that cannot be written as JSON.
  A refusal whose params cannot be written as JSON is answered with empty params and logged
  (cqrs-t78); a try that is stopped while the reply waits adds it once more (cqrs-t79).

  **Behaviour change (2026-12-25):** the `signal` a handler receives aborts when the try times out or
  its lease is lost; before, it never did. It is the signal of the handler's outgoing calls, not the
  job's own (`QUEUE_JOB`): a stop of the worker leaves it alone, so a deploy cuts no payment in flight
  (cqrs-t81). It needs a `@leyyo/queue` whose `ctx.signal` follows the job (the release of 2026-12-25 or
  later); with an older one it never aborts. A job sent outside a
  call (without a correlation id) also finds its kept reply again (cqrs-t74); before, its handler ran
  a second time.

- The handler can still run twice for one job, as with every queue: when the process dies between
  the end of the handler and the end of the job, or when the queue system gives the job to another
  pod meanwhile (a lock lost in a long outage, a try past `jobTimeoutMs`, a worker stopped before
  the reply was added). The pod that ran the handler keeps the reply in memory (at most 1000) and
  sends it if it gets the job back; another pod runs the handler. A command with side effects that
  must not repeat needs a key of its own in the handler (`@leyyo/caller-idempotency`, a unique
  record in the command's transaction). A reply may also come twice; `handle` takes the second one
  as the same.

**Behaviour change (2026-12-24):** a failed add of the reply no longer fails the job. Before, one
failed add ran the handler again: a card was charged twice, or a handler that refuses a repeat
(409) had its successful command answered as refused.

## Handling

```ts
import { cqrsQueueWorker } from '@leyyo/cqrs-queue';
import { ShipOrder } from '@leyyo/orders-contracts';

cqrsQueueWorker(ShipOrder, 'orders.ship-order', { concurrency: 5 });
```

- Called at import, it makes a `@Worker` class with one `@OnJob` method for the queue (named
  `ShipOrderQueueWorker`; `{ queue, connection }` for another connection), which `QueueHost`
  starts with the other workers of the application. It returns the class: an application that
  names its own `classes` lists it among them (`QueueHost` starts only the workers of its
  application), and tests pass it to `workers.mount({ workers })`.
- `QueueHost` starts the workers at bootstrap and stops them at shutdown. A job taken before the
  handlers are mounted waits for them, and `CqrsQueueHost` (joins the application on import)
  keeps them mounted until the workers stopped, so no job fails with
  `leyyo.cqrs.unknown-message` while the application starts or stops.
- Every job runs the `@CqrsCommandHandler` of the class here through `cqrsCommands.receive`: the fields
  are cast and validated with the field rules of the class, then the handler runs (inside the
  transaction when it asks for one), with the log line, the metrics and the span of
  `@leyyo/cqrs`.
- Data that does not pass the field rules fails the job at once (`ValidationError`); an error of
  the handler is a failed try, tried again as the queue says, and the job stays `failed` after
  its last try.
- The job's `dataVersion` reaches the handler as the second argument of `execute`
  (`execute(command, { dataVersion })`); the fields are still validated with the current class.
- The publishers of the queue are trusted: a queue carries no caller, so the command runs as the
  system, whoever added the job. Keep the writers of the queue to the services of its policy, or
  give `authorize` (a worker without it is warned about once, at import), which runs before the
  handler of every job with what the job carries (its
  queue, id, try, `dataVersion`, headers and raw data); `false` fails the try with
  `ForbiddenError`, tried again as the queue says. The headers are the ones the sending route
  gives with `job.headers`:

  ```ts
  // the sending service
  cqrsCommands.route(
    ShipOrder,
    cqrsQueue({ queue: 'orders.ship-order', job: { headers: { Caller: 'sales-service' } } }),
  );

  // the handling service
  cqrsQueueWorker(ShipOrder, 'orders.ship-order', {
    authorize: (call) => call.headers['Caller'] === 'sales-service',
  });
  ```

  A header is what the sender says, not a proof: whoever can add jobs to the queue can write it
  too. `authorize` sorts the jobs of the services that keep to the contract; the writers of the
  queue are still kept to its policy.

## Tests

The tests run on the memory queue of `@leyyo/queue/testing`, and against pg-boss on
`ly-postgres` when `QUEUE_PGBOSS_HOST` (or `SQL_POSTGRES_HOST`) is set, with
`QUEUE_PGBOSS_PASSWORD`, against BullMQ on `ly-redis` when `QUEUE_BULLMQ_URL` is set, and against
SQS on `ly-elasticmq` when `QUEUE_AWS_ENDPOINT` is set.
