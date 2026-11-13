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
