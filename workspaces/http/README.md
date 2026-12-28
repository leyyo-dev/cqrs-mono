<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                                     ░██         ░██      ░██
                                     ░██         ░██      ░██
 ░███████  ░████████░██░████░███████ ░████████░████████░████████░████████
░██    ░██░██    ░██░███   ░██░██████░██    ░██  ░██      ░██   ░██    ░██
░██       ░██    ░██░██     ░███████ ░██    ░██  ░██      ░██   ░██    ░██
░██    ░██░██   ░███░██           ░██░██    ░██  ░██      ░██   ░███   ░██
 ░███████  ░█████░██░██     ░███████ ░██    ░██   ░████    ░████░██░█████
                 ░██                                            ░██
                 ░██                                            ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 cqrs
🟩 command
🟩 query
🟩 http
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cqrs-http

Commands and queries of `@leyyo/cqrs` over HTTP: the sending service routes a class to another
service through an `HttpClient` of `@leyyo/http`, the handling service serves its local handlers
on the server of `@leyyo/server`.

```bash
npm install @leyyo/core @leyyo/common-http @leyyo/cqrs @leyyo/http @leyyo/server @leyyo/cqrs-http
```

## Sending

```ts
import { cqrsCommands, cqrsQueries } from '@leyyo/cqrs';
import { cqrsHttp } from '@leyyo/cqrs-http';
import { HttpClient } from '@leyyo/http';
import { CreateOrder, GetOrder } from '@leyyo/orders-contracts';

new HttpClient({
  name: 'orders',
  baseUrl: config.get(OrdersConfig).baseUrl,
  tokenProvider,
}).attach();
cqrsCommands.route(CreateOrder, cqrsHttp('orders'));
cqrsQueries.route(GetOrder, cqrsHttp('orders'));

const id = await cqrsCommands.send(Object.assign(new CreateOrder(), { customerId })); // string
```

- Every call is validated here, then posted with its fields as JSON:
  `POST {baseUrl}/leyyo/cqrs/commands/CreateOrder`, `POST {baseUrl}/leyyo/cqrs/queries/GetOrder`.
  `cqrsHttp(client, path)` takes the client by its name in `httpClients` (found at the first
  call) or the client itself; `path` replaces `/leyyo/cqrs` when something in between serves it
  elsewhere.
- `send` and `ask` resolve with what the handler of the other service returned, read as JSON
  (dates are strings there).
- An error of the other side comes back as its class, revived by the client: `ConflictError`, a
  registered error class of the contracts package; the field rules refusing the data there is a
  422, `ValidationError` with the refused fields as its items; a name the other side does not serve is
  `CqrsMessageNotFoundError` (404). A timeout or a network failure is the client's own error.
- The client sends the correlation id, the baggage and its token as for any request; a `POST` is
  never sent twice unless the client's `retry` names `POST` (cqrs-t68).

## Handling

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

- Called at import, before the server is mounted, it makes the controller (once; later calls add
  classes, each with the options it was served with) that serves
  `POST /leyyo/cqrs/commands/{Name}` and `POST /leyyo/cqrs/queries/{Name}` below the context
  path. Its FQN is in Leyyo's scope, so the server lets it under `/leyyo/`.
- The endpoints run commands that change state, so they are never open: `authorize` is required
  (`leyyo.cqrs.http.no-authorize` without it; cqrs-t39). It runs before every call, after the middleware of
  the application (`pipeline.use(...)`, e.g. `@Authenticate` of `@leyyo/security`) wrote the
  caller into the context, and sees the kind, the name, the class and its permission; `false`
  answers 403 `ForbiddenError`, a thrown `UnauthorizedError` 401. A service that trusts every
  caller says so: `authorize: () => true`.
- A class given as `{ type, permission }` also needs that permission:
  `permissionCheck.has(permission)` of `@leyyo/core` with no fallback, so without the hook of a
  security package it is 403.
- Only the classes given are served; another name answers 404 `CqrsMessageNotFoundError`. Two
  classes of one name are `leyyo.cqrs.http.duplicate-name`; a class without `@CqrsCommand()` (in
  `commands`) or `@CqrsQuery()` (in `queries`) is `leyyo.cqrs.http.not-a-message`; a served class
  without its local handler fails the start with `leyyo.cqrs.http.no-handler`.
- The maintenance commands of the hub turn these routes off like the application's own (503
  `RouteMaintenanceError`, with `Retry-After` when the end is known): every route, the path, or
  `controller: 'CqrsController'`. The probes and the metrics of Leyyo stay on.
- Every call runs the local handler through `cqrsCommands.receive` / `cqrsQueries.receive` (the field
  rules, the transaction, the log line, the metrics and the span of `@leyyo/cqrs`) in the context
  of the request (its correlation id, its caller) and answers 200 with what the handler returns
  (no body for nothing). Errors are answered as every error of the server.

## Tests

The tests run the sending and the handling side in one process, on `MemoryHttpProvider` of
`@leyyo/server` and `MemoryHttpClientProvider` of `@leyyo/http/testing`, with two copies of each contract
class (one routed, one handled).
