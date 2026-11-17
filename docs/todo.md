# Todo

## Transports

- [1][low] Finish sending commands to other services (moved from leyyo/app-mono's todo [8] on
  2026-11-14; the queue and HTTP transports and the routes of the base are built):
  - A command through a queue answers the id of its job, while its class declares the result of
    its handler (`CommandDto<R>`); decide whether the route should check this in the types.
  - A command through a queue whose sender waits for the result (request and reply over the
    queue), if a service needs it.
  - Run the queue transport against BullMQ (`my-redis`) and SQS; only the memory queue and pg-boss
    ran so far.
  - A sending service routes every command and query class it imports, one call each; decide
    whether `route` takes a list, or the classes of a whole contracts package.

## From the notes (user, 2026-11-17)

- [2][low] `queue/src/cqrs-queue-worker.ts` near 94 calls `commands.receive(...)` without a
  `signal`, and nothing warns when a worker has no `authorize` (audit 3, L12, L17).

## Docs out of date (user, 2026-11-17)

Found while writing `docs/use-cases.md`; the code is right, the docs follow it.

- [3][mid] The saga of leyyo/common-mono [48] points here, but this repository's docs and todo never
  mention it; add it to `docs/design.md` (or this list) so the link goes both ways.
